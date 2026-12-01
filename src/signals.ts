import type { TradeEventRecord } from '../vendor/makefun-bot.ts';
import type { MintTape } from './tracker.ts';

const SOL = 1_000_000_000;

export interface TapeStats {
  reserveSol: number;
  ageSlots: number;
  tradeCount: number;
  tradesPerSlot: number;
  uniqueBuyers: number;
  uniqueSellers: number;
  repeatBuyerShare: number;
  largestBuyerShare: number;
  buyFlowShare: number;
  netBuySol: number;
  momentum: number;
  lastIsBuy: boolean;
  creatorSold: boolean;
}

export interface Signals {
  stats: TapeStats;
  probe: boolean;
  graduationCandidate: boolean;
  conviction: number;
}

export function analyzeTape(tape: MintTape, slot: number, virtualQuote: bigint, virtualTokens: bigint, realQuote: bigint): Signals | null {
  if (virtualTokens <= 0n || virtualQuote <= 0n || tape.trades.length < 6) return null;
  const recent = tape.trades.filter((t) => slot - t.slot <= 48);
  if (recent.length < 6) return null;
  const buys = recent.filter((t) => t.is_buy);
  const sells = recent.filter((t) => !t.is_buy);
  const buyerVolume = new Map<string, number>();
  let buyVolume = 0;
  let sellVolume = 0;
  for (const t of buys) {
    const amount = Number(t.quote_amount) / SOL;
    buyerVolume.set(t.user, (buyerVolume.get(t.user) ?? 0) + amount);
    buyVolume += amount;
  }
  for (const t of sells) sellVolume += Number(t.quote_amount) / SOL;
  const uniqueBuyers = buyerVolume.size;
  const maxBuyer = Math.max(0, ...buyerVolume.values());
  const first = recent[0];
  const last = recent[recent.length - 1];
  const firstPrice = Number(first.virtual_quote_reserves) / Number(first.virtual_token_reserves);
  const lastPrice = Number(virtualQuote) / Number(virtualTokens);
  const span = Math.max(1, Math.min(48, slot - first.slot + 1));
  const created = tape.createdSlot ?? first.slot;
  const flowTotal = buyVolume + sellVolume;
  const stats: TapeStats = {
    reserveSol: Number(realQuote) / SOL,
    ageSlots: Math.max(0, slot - created),
    tradeCount: recent.length,
    tradesPerSlot: recent.length / span,
    uniqueBuyers,
    uniqueSellers: new Set(sells.map((t) => t.user)).size,
    repeatBuyerShare: buys.length ? (buys.length - uniqueBuyers) / buys.length : 0,
    largestBuyerShare: buyVolume ? maxBuyer / buyVolume : 1,
    buyFlowShare: flowTotal ? buyVolume / flowTotal : 0,
    netBuySol: buyVolume - sellVolume,
    momentum: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
    lastIsBuy: last.is_buy,
    creatorSold: tape.creatorSold,
  };

  // Small, single-use probes cover the minimum round-trip rule while filtering creator exits,
  // concentrated flow, and exhausted spikes. Their exposure is capped at 20m lamports.
  const probe = stats.reserveSol >= 1.6 && stats.reserveSol < 35 &&
    stats.uniqueBuyers >= 8 && stats.tradeCount >= 10 && stats.tradesPerSlot >= 0.70 &&
    stats.buyFlowShare >= 0.55 && stats.buyFlowShare <= 0.82 &&
    stats.largestBuyerShare <= 0.35 && !stats.creatorSold && stats.netBuySol > 0 &&
    stats.momentum >= -0.06 && stats.momentum <= 0.14 && stats.lastIsBuy;

  // Snapshot study: among fast curves that first reached 35 SOL, future graduates had much
  // broader recent participation and lower wallet concentration. Buy flow itself was lower.
  const nearCurve = stats.reserveSol >= 35 && stats.reserveSol < 85;
  const graduatedVelocity = stats.reserveSol >= 65
    ? stats.uniqueBuyers >= 60 && stats.tradesPerSlot >= 2.2 && stats.largestBuyerShare <= 0.22
    : stats.reserveSol >= 55
      ? stats.uniqueBuyers >= 50 && stats.tradesPerSlot >= 1.7 && stats.largestBuyerShare <= 0.25
      : stats.uniqueBuyers >= 60 && stats.tradesPerSlot >= 2.0 && stats.largestBuyerShare <= 0.20;
  const graduationCandidate = nearCurve && graduatedVelocity &&
    stats.buyFlowShare >= 0.52 && stats.buyFlowShare <= 0.88 &&
    stats.repeatBuyerShare >= 0.07 && stats.ageSlots <= 1_800 &&
    !stats.creatorSold && stats.netBuySol > 0;

  const breadth = Math.min(stats.uniqueBuyers / 60, 1.5);
  const activity = Math.min(stats.tradesPerSlot / 2, 1.5);
  const dispersion = 1 - stats.largestBuyerShare;
  const balancedFlow = 1 - Math.abs(stats.buyFlowShare - 0.70);
  const conviction = breadth * activity * dispersion * balancedFlow;
  return { stats, probe, graduationCandidate, conviction };
}

export function priceOf(trade: Pick<TradeEventRecord, 'virtual_quote_reserves' | 'virtual_token_reserves'>): number {
  return Number(trade.virtual_quote_reserves) / Number(trade.virtual_token_reserves);
}
