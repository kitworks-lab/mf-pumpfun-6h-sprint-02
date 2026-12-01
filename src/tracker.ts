import type { ChainEvent, TradeEventRecord } from '../vendor/makefun-bot.ts';

export interface MintTape {
  mint: string;
  creator: string | null;
  createdSlot: number | null;
  complete: boolean;
  creatorSold: boolean;
  trades: TradeEventRecord[];
}

export class TapeTracker {
  readonly mints = new Map<string, MintTape>();

  observe(events: readonly ChainEvent[]): void {
    for (const event of events) {
      if (event.event === 'CreateEvent') {
        const tape = this.get(event.mint);
        tape.creator = event.creator;
        tape.createdSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        const tape = this.get(event.mint);
        tape.creator ??= event.creator;
        if (!event.is_buy && event.user === tape.creator) tape.creatorSold = true;
        tape.trades.push(event);
        if (tape.trades.length > 320) tape.trades.splice(0, tape.trades.length - 320);
      } else {
        this.get(event.mint).complete = true;
      }
    }
  }

  private get(mint: string): MintTape {
    let tape = this.mints.get(mint);
    if (!tape) {
      tape = { mint, creator: null, createdSlot: null, complete: false, creatorSold: false, trades: [] };
      this.mints.set(mint, tape);
    }
    return tape;
  }
}
