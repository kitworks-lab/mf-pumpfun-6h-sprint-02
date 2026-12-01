import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './src/strategy.ts';

const strategy = new Strategy();
await runBot({ onBatch: (state, batch) => strategy.onBatch(state, batch) });
