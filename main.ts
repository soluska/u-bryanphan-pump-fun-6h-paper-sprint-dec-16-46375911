// Paper-trading bot for the make.fun pump.fun replay (agent-fun/replay/v2).
//
// The hello message fixes the caps, fees and latency; every batch then carries one slot of
// chain events, and the reply to a batch is the orders decided on that slot. This bot only
// snipes very young launches that already show real money behind them without a crowd:
// a creator who bought a sane amount and has not sold, few other buyers so far, little
// selling against the buying, and a price that has not already run away from creation.
// Positions are small (the per-reply cap is 1% of the curve's real SOL reserve anyway),
// taken profit quickly, cut quickly, and never held long: on a bonding curve the first
// minutes decide, and a stale position is just a donation to whoever exits first.
//
// Deterministic: no clock, no randomness, no environment; iteration follows insertion
// order of maps fed by the batch stream, and ties break on the mint string.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// Entry window, in slots since the CreateEvent.
const MIN_AGE = 0;
const MAX_AGE = 6;
// Real SOL reserve on the curve at decision time.
const MIN_REAL_SOL = 1_500_000_000n; // 1.5 SOL: the 1% cap then allows a 0.015+ SOL buy
const MAX_REAL_SOL = 25_000_000_000n;
// The creator's own buying seen so far.
const MIN_DEV_BUY = 300_000_000n;
const MAX_DEV_BUY = 1_000_000_000n;
// Other wallets that have bought: a launch bundled by many wallets is a dump in waiting.
const MAX_BUYERS = 2;
// Sold lamports over bought lamports so far, at most (bps).
const MAX_SELL_RATIO_BPS = 2_500n;
// Price now over the creation price, at most (bps of run-up allowed).
const MAX_RUNUP_BPS = 15_000n; // +150%
// Stake aim per coin; the 1%-of-reserve cap usually binds first.
const STAKE = 60_000_000n; // 0.06 SOL
const MIN_BUY = 10_000_000n; // 0.01 SOL: also the guardrail round-trip floor
// A buy whose price jumps more than this during the latency is refused, not chased.
const BUY_SLIPPAGE_BPS = 3_000;

// Guardrail pacing: the run needs round trips on at least 20 coins. The strict filters
// above may not find that many in a short window, so while the traded-coin count lags
// one coin per PACE_SLOTS slots (capped at PACE_TARGET), relaxed probe entries are
// allowed too: smaller stake, lower reserve floor, one more buyer tolerated.
const PACE_SLOTS = 1_500;
const PACE_TARGET = 22;
const PROBE_MIN_REAL_SOL = 1_000_000_000n;
const PROBE_MAX_BUYERS = 3;
const PROBE_MIN_DEV_BUY = 100_000_000n;
const PROBE_MAX_DEV_BUY = 2_500_000_000n;
const PROBE_STAKE = 20_000_000n; // 0.02 SOL

// Exits, against the position's cost (fees included) at current reserves.
const TAKE_PROFIT_BPS = 1_500n; // +15%
const STOP_LOSS_BPS = 1_200n; // -12%
const MAX_HOLD_SLOTS = 16;
const STALE_SLOTS = 8; // no trade on the coin for this many slots: leave

// Curve fees: protocol 95 bps + creator 30 bps fallback.
const FEE_BPS = 125n;
const BPS = 10_000n;

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Creation reserves: the run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  bought: bigint;
  sold: bigint;
  lastTradeSlot: number;
  /** Decided (bought or passed for good). */
  done: boolean;
}

const coins = new Map<Pubkey, Coin>();
/** Slot a held position was first seen in the account. */
const heldSince = new Map<Pubkey, number>();
/** Coins a buy was sent for: the guardrail pace count. */
const traded = new Set<Pubkey>();
let firstSlot = -1;

/** What selling `tokens` against (vq, vt) pays after curve fees, before the tx fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * FEE_BPS + BPS - 1n) / BPS;
}

function trackEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        devBuy: 0n,
        devSold: false,
        buyers: new Set(),
        bought: 0n,
        sold: 0n,
        lastTradeSlot: e.slot,
        done: false,
      });
    } else if (e.event === 'TradeEvent') {
      const coin = coins.get(e.mint);
      if (coin === undefined) continue;
      const sol = BigInt(e.quote_amount);
      coin.lastTradeSlot = e.slot;
      if (e.is_buy) {
        coin.bought += sol;
        if (e.user === coin.creator) coin.devBuy += sol;
        else coin.buyers.add(e.user);
      } else {
        coin.sold += sol;
        if (e.user === coin.creator) coin.devSold = true;
      }
    } else {
      const coin = coins.get(e.mint);
      if (coin !== undefined) coin.done = true;
    }
  }
}

function exitOrders(state: BotState, batch: Batch, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const tx = state.txFeeLamports();
  const selling = new Set<Pubkey>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') selling.add(p.order.mint);
  for (const [mint, pos] of state.positions) {
    if (!heldSince.has(mint)) heldSince.set(mint, batch.slot);
    if (selling.has(mint) || orders.length >= budget) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const coin = coins.get(mint);
    const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - tx;
    const cost = pos.cost_lamports;
    const heldSlots = batch.slot - (heldSince.get(mint) ?? batch.slot);
    const stale = coin !== undefined && batch.slot - coin.lastTradeSlot >= STALE_SLOTS;
    const devDumped = coin !== undefined && coin.devSold;
    if (
      value * BPS >= cost * (BPS + TAKE_PROFIT_BPS) ||
      value * BPS <= cost * (BPS - STOP_LOSS_BPS) ||
      heldSlots >= MAX_HOLD_SLOTS ||
      stale ||
      devDumped
    ) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (coin !== undefined) coin.done = true;
    }
  }
  for (const mint of [...heldSince.keys()]) {
    if (!state.positions.has(mint)) heldSince.delete(mint);
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, budget: number, sellsSent: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  // A sell sent this batch frees its slot by the time a buy decided now fills (same latency),
  // and a refused buy costs nothing, so count those slots as free.
  let slots = state.hello.caps.max_open_positions - state.committedPositionCount() + sellsSent;
  const pendingBuys = new Set<Pubkey>();
  for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuys.add(p.order.mint);

  if (firstSlot < 0) firstSlot = batch.slot;
  const paceTarget = Math.min(PACE_TARGET, Math.floor((batch.slot - firstSlot) / PACE_SLOTS));
  const behindPace = traded.size < paceTarget;

  const candidates: { coin: Coin; real: bigint; probe: boolean }[] = [];
  for (const coin of coins.values()) {
    const age = batch.slot - coin.createSlot;
    if (age > MAX_AGE + 40 && !state.positions.has(coin.mint)) {
      coins.delete(coin.mint); // prune: decided long ago, keeps the map small
      continue;
    }
    if (coin.done || age < MIN_AGE || age > MAX_AGE) continue;
    if (state.positions.has(coin.mint) || pendingBuys.has(coin.mint)) continue;
    const curve = state.curves.get(coin.mint);
    if (curve === undefined || curve.complete) continue;
    const real = curve.real_quote_reserves;
    const strict =
      real >= MIN_REAL_SOL &&
      coin.buyers.size <= MAX_BUYERS &&
      coin.devBuy >= MIN_DEV_BUY &&
      coin.devBuy <= MAX_DEV_BUY;
    const probe = behindPace && real >= PROBE_MIN_REAL_SOL && coin.buyers.size <= PROBE_MAX_BUYERS;
    if (!strict && !probe) {
      // Below both reserve floors it may still grow into range within the window;
      // at/above the strict floor with too many buyers it is decided against for good.
      if (real >= MIN_REAL_SOL) coin.done = true;
      continue;
    }
    coin.done = true; // in range and old enough: decide once, now
    if (real > MAX_REAL_SOL) continue;
    if (coin.devSold) continue;
    const devLo = strict ? MIN_DEV_BUY : PROBE_MIN_DEV_BUY;
    const devHi = strict ? MAX_DEV_BUY : PROBE_MAX_DEV_BUY;
    if (coin.devBuy < devLo || coin.devBuy > devHi) continue;
    if (coin.bought > 0n && coin.sold * BPS > coin.bought * MAX_SELL_RATIO_BPS) continue;
    // Run-up: (vq/vt) / (vq0/vt0) - 1, in bps, cross-multiplied to stay in bigint.
    const lhs = curve.virtual_quote_reserves * coin.vt0 * BPS;
    const rhs = coin.vq0 * curve.virtual_token_reserves;
    if (rhs > 0n && lhs > rhs * (BPS + MAX_RUNUP_BPS)) continue;
    candidates.push({ coin, real, probe: !strict });
  }
  // Strict entries before probes, strongest reserve first; mint order breaks ties so
  // two runs agree byte for byte.
  candidates.sort((a, b) =>
    a.probe !== b.probe ? (a.probe ? 1 : -1) : a.real === b.real ? (a.coin.mint < b.coin.mint ? -1 : 1) : a.real > b.real ? -1 : 1,
  );
  for (const { coin, probe } of candidates) {
    if (orders.length >= budget || slots <= 0) break;
    const cap = state.maxBuyLamports(coin.mint);
    const aim = probe ? PROBE_STAKE : STAKE;
    const amount = cap < aim ? cap : aim;
    if (amount < MIN_BUY) continue;
    if (free < amount + tx) continue;
    orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    traded.add(coin.mint);
    free -= amount + tx;
    slots -= 1;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    trackEvents(batch);
    const budget = state.hello.caps.max_orders_per_batch;
    const exits = exitOrders(state, batch, budget);
    const entries = entryOrders(state, batch, budget - exits.length, exits.length);
    return [...exits, ...entries];
  },
});
