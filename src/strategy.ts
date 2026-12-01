import type { Batch, BotState, OrderInput } from '../vendor/makefun-bot.ts';
import { analyzeTape, priceOf } from './signals.ts';
import { TapeTracker } from './tracker.ts';

const MIN_ROUND_TRIP_BUY = 10_000_000n;
const PROBE_SIZE = 10_000_000n;
const SCOUT_SIZE = 30_000_000n;
const RUNNER_TARGET = 600_000_000n;
const PROBE_LIMIT = 25;
const MAX_RUNNERS = 2;
const SLIPPAGE_BPS = 10_000;

interface HoldingPlan {
  graduationWatch: boolean;
  scaled: boolean;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  peakReserve: number;
  reserveAtEntry: number;
}

type BuyKind = 'probe' | 'scout' | 'scale';

export class Strategy {
  private readonly tracker = new TapeTracker();
  private readonly holding = new Map<string, HoldingPlan>();
  private readonly pendingBuy = new Map<string, BuyKind>();
  private readonly pendingReserve = new Map<string, number>();
  private readonly lastEntryReserve = new Map<string, number>();
  private readonly pendingSell = new Set<string>();
  private readonly attempted = new Set<string>();

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.tracker.observe(batch.events);
    this.processFills(batch);

    const signals = new Map<string, ReturnType<typeof analyzeTape>>();
    for (const tape of this.tracker.mints.values()) {
      const curve = state.curves.get(tape.mint);
      if (!curve) continue;
      signals.set(tape.mint, analyzeTape(
        tape, state.slot, curve.virtual_quote_reserves, curve.virtual_token_reserves, curve.real_quote_reserves,
      ));
    }

    const orders: OrderInput[] = [];
    for (const [mint, position] of state.positions) {
      if (this.pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const tape = this.tracker.mints.get(mint);
      const signal = signals.get(mint);
      if (!curve || !tape || curve.complete || !signal) continue;
      let plan = this.holding.get(mint);
      if (!plan) {
        const current = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        plan = {
          graduationWatch: false,
          scaled: false,
          entryPrice: current,
          peakPrice: current,
          entrySlot: state.slot,
          peakReserve: signal.stats.reserveSol,
          reserveAtEntry: signal.stats.reserveSol,
        };
        this.holding.set(mint, plan);
      }
      const currentPrice = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      plan.peakPrice = Math.max(plan.peakPrice, currentPrice);
      plan.peakReserve = Math.max(plan.peakReserve, signal.stats.reserveSol);
      const age = state.slot - plan.entrySlot;
      const fromEntry = currentPrice / plan.entryPrice - 1;
      const fromPeak = currentPrice / plan.peakPrice - 1;
      const strongFlowBreak = signal.stats.buyFlowShare < 0.34 && signal.stats.netBuySol < -0.12;
      const stopped = fromEntry <= -0.24 || (plan.graduationWatch && fromEntry <= -0.18 && strongFlowBreak);
      const runnerTrail = plan.graduationWatch && plan.peakPrice / plan.entryPrice >= 1.18 && fromPeak <= -0.18;
      const stalledBeforeProgress = plan.graduationWatch && age >= 180 && plan.peakReserve < plan.reserveAtEntry + 15;
      const failedToReachLateCurve = plan.graduationWatch && age >= 300 && plan.peakReserve < 65;
      const runnerStale = plan.graduationWatch && age >= (plan.scaled ? 600 : 420);
      const probeExit = !plan.graduationWatch && (age >= 24 && !signal.graduationCandidate || fromEntry <= -0.12 || (fromEntry >= 0.12 && fromPeak <= -0.07));
      if (tape.creatorSold || stopped || runnerTrail || stalledBeforeProgress || failedToReachLateCurve || runnerStale || probeExit) {
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        this.pendingSell.add(mint);
        if (orders.length >= 5) break;
      }
    }
    if (orders.length > 0) return orders;

    const openRunners = [...this.holding.values()].filter((p) => p.graduationWatch).length +
      [...this.pendingBuy.values()].filter((k) => k === 'scout' || k === 'scale').length;
    const candidates = [...signals.entries()]
      .filter((entry): entry is [string, NonNullable<(typeof entry)[1]>] => entry[1] !== null)
      .sort((a, b) => b[1].conviction - a[1].conviction || compareText(a[0], b[0]));

    // Promotion and fresh graduation candidates take priority over guardrail probes.
    for (const [mint, signal] of candidates) {
      if (!signal.graduationCandidate) continue;
      if (this.pendingBuy.has(mint) || this.pendingSell.has(mint)) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_ROUND_TRIP_BUY || state.freeCashLamports() < 200_000_000n) continue;
      if (state.positions.has(mint)) {
        const plan = this.holding.get(mint);
        if (plan?.graduationWatch && (plan.scaled || signal.stats.reserveSol < 65)) continue;
        if (!plan?.graduationWatch && openRunners >= MAX_RUNNERS) continue;
        const holding = state.positions.get(mint)!;
        const target = plan?.graduationWatch
          ? RUNNER_TARGET
          : minBig(cap * 95n / 100n, SCOUT_SIZE);
        const amount = target > holding.cost_lamports ? target - holding.cost_lamports : 0n;
        if (amount < MIN_ROUND_TRIP_BUY || amount > cap || amount + state.txFeeLamports() > state.freeCashLamports()) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
        this.pendingBuy.set(mint, plan?.graduationWatch ? 'scale' : 'scout');
        this.pendingReserve.set(mint, signal.stats.reserveSol);
        break;
      }
      const priorReserve = this.lastEntryReserve.get(mint);
      if (priorReserve !== undefined && signal.stats.reserveSol < priorReserve + 10) continue;
      if (openRunners >= MAX_RUNNERS || state.committedPositionCount() >= 5) continue;
      const amount = minBig(cap * 95n / 100n, SCOUT_SIZE);
      if (amount < MIN_ROUND_TRIP_BUY || amount + state.txFeeLamports() > state.freeCashLamports()) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
      this.pendingBuy.set(mint, 'scout');
      this.pendingReserve.set(mint, signal.stats.reserveSol);
      this.lastEntryReserve.set(mint, signal.stats.reserveSol);
      this.attempted.add(mint);
      break;
    }
    if (orders.length > 0) return orders;

    if (this.attempted.size >= PROBE_LIMIT || state.committedPositionCount() >= 5) return orders;
    for (const [mint, signal] of candidates) {
      if (!signal.probe || this.attempted.has(mint) || this.pendingBuy.has(mint) || this.pendingSell.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = minBig(PROBE_SIZE, cap * 95n / 100n);
      if (amount < MIN_ROUND_TRIP_BUY || amount + state.txFeeLamports() > state.freeCashLamports()) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
      this.pendingBuy.set(mint, 'probe');
      this.pendingReserve.set(mint, signal.stats.reserveSol);
      this.lastEntryReserve.set(mint, signal.stats.reserveSol);
      this.attempted.add(mint);
      break;
    }
    return orders;
  }

  private processFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const kind = this.pendingBuy.get(fill.mint);
      if (fill.side === 'buy' && kind) {
        this.pendingBuy.delete(fill.mint);
        const reserveAtFill = this.pendingReserve.get(fill.mint) ?? 0;
        this.pendingReserve.delete(fill.mint);
        const position = batch.account.positions.find((p) => p.mint === fill.mint);
        if (fill.status === 'filled' && position && BigInt(position.token_amount) > 0n) {
          this.lastEntryReserve.set(fill.mint, reserveAtFill);
          const tape = this.tracker.mints.get(fill.mint);
          const lastTrade = tape?.trades[tape.trades.length - 1];
          const fillPrice = lastTrade ? priceOf(lastTrade) : Number(position.cost_lamports) / Number(position.token_amount);
          const old = this.holding.get(fill.mint);
          this.holding.set(fill.mint, {
            graduationWatch: kind === 'scout' || kind === 'scale' || old?.graduationWatch === true,
            scaled: kind === 'scale' || old?.scaled === true,
            entryPrice: Number(position.cost_lamports) / Number(position.token_amount),
            peakPrice: Math.max(old?.peakPrice ?? fillPrice, fillPrice),
            entrySlot: kind === 'scout' ? fill.slot : old?.entrySlot ?? fill.slot,
            peakReserve: kind === 'scout' ? reserveAtFill : Math.max(old?.peakReserve ?? 0, reserveAtFill),
            reserveAtEntry: kind === 'scout' ? reserveAtFill : old?.reserveAtEntry ?? reserveAtFill,
          });
        }
      }
      if (fill.side === 'sell') {
        this.pendingSell.delete(fill.mint);
        if (!batch.account.positions.some((p) => p.mint === fill.mint)) this.holding.delete(fill.mint);
      }
    }
  }
}

function minBig(a: bigint, b: bigint): bigint { return a < b ? a : b; }
function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
