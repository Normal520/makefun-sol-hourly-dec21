// Hourly SOL/USDC paper-trading bot (bars-replay/v1, long only).
//
// The final window is 72 hourly bars over a 7-symbol Solana universe with no
// warm-up, a 25% per-symbol weight cap, 10 bps fees + 5 bps slippage, and a
// guardrail of at least 8 trades. The prize requires beating an equal-weight
// buy-and-hold of the whole universe, so this bot does two things buy-and-hold
// does not: it concentrates in the strongest names, and it steps aside to cash
// when the whole universe is trending down.
//
// Strategy, decided on bar closes and filled at the next open (latency 1):
//   - Score each symbol by a volatility-penalised blend of 6h/12h/24h log
//     returns (weights 0.3/0.4/0.3 over whichever lookbacks exist yet), minus
//     half its hourly return volatility over the last up-to-24 bars. Short
//     lookbacks matter because a 72-bar window gives no time for slow signals.
//   - Regime from the universe median 24h (or longest available >=12h) return
//     and breadth (share of symbols up over that span):
//       risk-on   (median >= 0):            top 4 at 24% of equity each
//       cautious  (median < 0):             top 3 at 13% each
//       risk-off  (median < -0.5% and breadth <= 2/7): top 3 probe at 6% each
//     The probe keeps the bot participating (and clears the min-trades
//     guardrail) without betting the account on a falling market; it also
//     means a sharp reversal is partly captured before the next rebalance.
//   - First decision after 6 bars of history (or at the end of a warm-up if
//     the harness provides one), then rebalance every 18 bars: in a 72-bar
//     window that is four rotations, enough to follow a regime change without
//     paying 15 bps a side to chase hourly noise. Between rebalances a held
//     position is sold if it is down more than 6% from cost, and a universe
//     crash (median 12h return below -3%) exits everything immediately.
//   - Rebalancing is two-phase: sells (exits and trims) go out on the decision
//     bar, buys on the next bar once sale proceeds are actually in cash.
//     Trades smaller than 1.5% of equity are skipped so fees do not churn the
//     account; full exits always trade. Slippage is capped at 150 bps so a
//     gapping open is refused rather than filled at a bad price.
//
// Deterministic, no network, no lookahead: only closes already received are
// read, and every sizing decision is capped by the hello caps, the cash on
// hand, and the per-symbol weight room the SDK reports.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const FIRST_DECISION_BARS = 6;
const REBALANCE_EVERY = 18;
const MAX_SLIPPAGE_BPS = 150;
const MIN_TRADE_BPS = 150n; // skip rebalancing trades under 1.5% of equity
const STOP_LOSS = 0.94; // sell a position worth <= 94% of its cost
const CRASH_MEDIAN_12H = -0.03; // universe median 12h return that forces an exit

/** Closes per symbol, oldest first, in raw price units as floats (ratios only). */
const closes = new Map<string, number[]>();
/** Target weights (bps of equity) chosen on a decision bar, bought next bar. */
let pendingBuys: Map<string, number> | null = null;
let nextDecisionSeq = -1;
/** Symbols stopped out recently: excluded from targets until this seq, so a
 *  stop-loss is not immediately undone by the next rebalance rebuying it. */
const stoppedUntil = new Map<string, number>();

function logReturn(symbol: string, barsAgo: number): number | null {
  const c = closes.get(symbol);
  if (c === undefined || c.length <= barsAgo) return null;
  const then = c[c.length - 1 - barsAgo]!;
  const now = c[c.length - 1]!;
  if (then <= 0 || now <= 0) return null;
  return Math.log(now / then);
}

function hourlyVolatility(symbol: string): number {
  const c = closes.get(symbol);
  if (c === undefined || c.length < 7) return 0;
  const rets: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) {
    if (c[i - 1]! > 0 && c[i]! > 0) rets.push(Math.log(c[i]! / c[i - 1]!));
  }
  if (rets.length < 6) return 0;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function score(symbol: string): number {
  let weighted = 0;
  let weightSum = 0;
  for (const [barsAgo, weight] of [[6, 0.3], [12, 0.4], [24, 0.3]] as const) {
    const r = logReturn(symbol, barsAgo);
    if (r !== null) {
      weighted += weight * r;
      weightSum += weight;
    }
  }
  if (weightSum === 0) return -Infinity;
  return weighted / weightSum - 0.5 * hourlyVolatility(symbol);
}

/** Target weights in bps of equity for the coming 18 bars. */
function targetWeights(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
  const ranked = [...symbols]
    .filter((s) => (stoppedUntil.get(s) ?? -1) <= state.seq)
    .sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));

  // Universe regime over the longest span available (24h, else 12h, else 6h).
  let regimeReturns: number[] = [];
  let regimeSpan = 6;
  for (const span of [24, 12, 6]) {
    regimeReturns = symbols.map((s) => logReturn(s, span)).filter((r): r is number => r !== null);
    regimeSpan = span;
    if (regimeReturns.length >= Math.ceil(symbols.length / 2)) break;
  }
  const sorted = [...regimeReturns].sort((a, b) => a - b);
  const median = sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)]!;
  const breadth = regimeReturns.filter((r) => r > 0).length;

  const maxWeight = state.hello.caps.max_weight_bps;
  const pick = (count: number, weightBps: number): Map<string, number> =>
    new Map(ranked.slice(0, count).map((s) => [s, Math.min(weightBps, maxWeight - 100)] as const));

  if (median < -0.005 && breadth <= 2) return pick(3, 600); // risk-off probe
  // A 6h-old regime read is too thin to bet 96% of equity on: stay cautious
  // until at least 12h of history confirms the direction.
  if (median < 0 || regimeSpan < 12) return pick(3, 1300); // cautious
  return pick(4, 2400); // risk-on
}

function sellsToward(state: BarsState, targets: Map<string, number>): SellInput[] {
  const sells: SellInput[] = [];
  const minTrade = (state.equity * MIN_TRADE_BPS) / BPS;
  for (const [symbol, held] of state.positions) {
    const value = state.value(symbol, held.qty);
    const targetValue = (state.equity * BigInt(targets.get(symbol) ?? 0)) / BPS;
    if (value <= targetValue) continue;
    const excess = value - targetValue;
    const fullExit = targetValue === 0n;
    if (!fullExit && excess < minTrade) continue;
    const qty = fullExit || value === 0n ? held.qty : (held.qty * excess) / value;
    if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return sells.slice(0, state.hello.caps.max_orders_per_bar);
}

function buysToward(state: BarsState, targets: Map<string, number>): BuyInput[] {
  const buys: BuyInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const minTrade = (state.equity * MIN_TRADE_BPS) / BPS;
  let cash = state.cash;
  // Keep a small cash buffer so fees never push a buy over the cash on hand.
  const reserve = state.equity / 200n;
  for (const [symbol, weightBps] of targets) {
    if (buys.length >= state.hello.caps.max_orders_per_bar) break;
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const currentValue = held === undefined ? 0n : state.value(symbol, held.qty);
    const targetValue = (state.equity * BigInt(weightBps)) / BPS;
    if (targetValue <= currentValue) continue;
    let amount = targetValue - currentValue;
    const room = (state.weightRoom(symbol) * 99n) / 100n;
    if (amount > room) amount = room;
    const spendable = cash > reserve ? cash - reserve : 0n;
    if (amount > spendable) amount = spendable;
    if (amount < minNotional) continue;
    if (currentValue > 0n && amount < minTrade) continue;
    buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= amount;
  }
  return buys;
}

await runBars({
  onHello(state) {
    nextDecisionSeq = Math.max(FIRST_DECISION_BARS, state.warmupBars);
  },
  onBatch(state, batch): OrderInput[] {
    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(bar.c));
      if (list.length > 64) list.shift();
      closes.set(bar.symbol, list);
    }
    if (state.warmingUp) return [];

    // Phase two of a rebalance: buys, now that sale proceeds are in cash.
    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      return buysToward(state, targets);
    }

    if (batch.seq >= nextDecisionSeq) {
      nextDecisionSeq = batch.seq + REBALANCE_EVERY;
      const targets = targetWeights(state);
      pendingBuys = targets;
      return sellsToward(state, targets);
    }

    // Between rebalances: a universe-wide crash exits everything at once
    // rather than waiting for the next decision for the next decision.
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const returns12 = symbols.map((s) => logReturn(s, 12)).filter((r): r is number => r !== null);
    if (returns12.length >= Math.ceil(symbols.length / 2) && state.positions.size > 0) {
      const sorted = [...returns12].sort((a, b) => a - b);
      const median12 = sorted[Math.floor(sorted.length / 2)]!;
      if (median12 < CRASH_MEDIAN_12H) {
        for (const symbol of state.positions.keys()) stoppedUntil.set(symbol, batch.seq + REBALANCE_EVERY);
        return [...state.positions].map(([symbol, held]): SellInput => ({
          side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
        })).slice(0, state.hello.caps.max_orders_per_bar);
      }
    }

    // Otherwise only the per-position stop-loss speaks, and a stopped symbol
    // sits out the next rebalance instead of being rebought into the fall.
    const sells: SellInput[] = [];
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      if (held.cost > 0n && Number(value) <= Number(held.cost) * STOP_LOSS) {
        stoppedUntil.set(symbol, batch.seq + REBALANCE_EVERY);
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
