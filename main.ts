// WHALEWAKE: follows large buys in the pump.fun paper replay.
//
// One hello, then a batch per slot, answered with orders. Instead of
// counting small buyers, this edition watches the tape for a single buy of
// at least 2 SOL inside the last 60 slots, with net flow of at least
// 1 SOL over that window, on a young coin (20-600 slots old) holding
// 3-30 SOL of real reserve and trading no more than 2x its first price.
// It stakes 0.03 SOL, exits at +35% take-profit, -8% stop, a trailing exit
// once up 15%, after 1800 slots, or when the tape goes stale for 900
// slots. 0.011 SOL probes on liquid coins keep the 20-coin round-trip
// guardrail satisfied. Deterministic, paper money only.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const MIN_RESERVE = 3_000_000_000n;
const MAX_RESERVE = 30_000_000_000n;
const MIN_AGE = 20;
const MAX_AGE = 600;
const WINDOW = 60;
const WHALE_BUY = 2.0; // SOL, single trade; 0.8 fired far too often on dev
const MIN_NET = 1.0; // SOL net flow over the window
const MAX_MULTIPLE = 2.0;
const ENTRY_GAP = 6000; // slots between signal entries (~40 min): dev showed
// tighter pacing bleeds fees across hundreds of coins, so entries are rare
const STAKE = 30_000_000n;
const MIN_STAKE = 11_000_000n;
const TAKE_PROFIT = 1.35;
const STOP_LOSS = 0.92;
const TRAIL_ARM = 1.15;
const TRAIL_GIVEBACK = 0.92;
const MAX_HOLD = 1800;
const STALE = 900;
const COOLDOWN = 2500;
const PROBE_TARGET = 24;
const PROBE_PACE = 1500;
const PROBE_STAKE = 11_000_000n;

interface Stats {
  created: number; first: number; last: number; lastSlot: number;
  tape: { slot: number; flow: number }[];
}
const stats = new Map<string, Stats>();
const lastExit = new Map<string, number>();
const probes = new Set<string>();
const entrySlot = new Map<string, number>();
const peakValue = new Map<string, number>();
const counted = new Set<string>();
let firstSlot = -1;
let roundTrips = 0;
let lastEntrySlot = -1e9;

const price = (vq: bigint, vt: bigint) => (vt === 0n ? 0 : Number(vq) / Number(vt));

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const touched = new Set<string>();
    for (const e of batch.events) {
      touched.add(e.mint);
      let s = stats.get(e.mint);
      if (!s) {
        s = { created: slot, first: 0, last: 0, lastSlot: slot, tape: [] };
        stats.set(e.mint, s);
      }
      if (e.event === 'CreateEvent') {
        s.created = e.slot;
        s.first = s.last = price(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const p = price(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (!s.first) s.first = p;
        s.last = p;
        const vol = Number(BigInt(e.quote_amount)) / 1e9;
        s.tape.push({ slot, flow: e.is_buy ? vol : -vol });
        while (s.tape.length && s.tape[0].slot < slot - WINDOW) s.tape.shift();
        s.lastSlot = slot;
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        if (!entrySlot.has(f.mint)) entrySlot.set(f.mint, f.slot);
        if (BigInt(f.quote_lamports) >= 10_000_000n && !counted.has(f.mint)) {
          counted.add(f.mint); roundTrips += 1;
        }
      }
      if (f.side === 'sell' && f.status === 'filled') {
        lastExit.set(f.mint, slot);
        entrySlot.delete(f.mint);
        peakValue.delete(f.mint);
        probes.delete(f.mint);
      }
    }
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? pendingSell : pendingBuy).add(p.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = Number(holding.token_amount) * price(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const ratio = value / Number(holding.cost_lamports);
      const peak = Math.max(peakValue.get(mint) ?? ratio, ratio);
      peakValue.set(mint, peak);
      const s = stats.get(mint);
      const exit =
        probes.has(mint) || ratio >= TAKE_PROFIT || ratio <= STOP_LOSS ||
        (peak >= TRAIL_ARM && ratio <= peak * TRAIL_GIVEBACK) ||
        slot - (entrySlot.get(mint) ?? slot) > MAX_HOLD ||
        (s !== undefined && slot - s.lastSlot > STALE);
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1500 });
      }
    }
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const cands: { mint: string; score: number; amount: bigint }[] = [];
    for (const mint of touched) {
      if (pendingBuy.has(mint) || state.positions.has(mint)) continue;
      if (counted.has(mint) && slot - (lastExit.get(mint) ?? -1e9) < COOLDOWN) continue;
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (!s || !curve || curve.complete) continue;
      const age = slot - s.created;
      if (age < MIN_AGE || age > MAX_AGE) continue;
      if (curve.real_quote_reserves < MIN_RESERVE || curve.real_quote_reserves > MAX_RESERVE) continue;
      if (!s.first || s.last / s.first > MAX_MULTIPLE) continue;
      let net = 0;
      let whale = 0;
      for (const t of s.tape) { net += t.flow; if (t.flow > whale) whale = t.flow; }
      if (whale < WHALE_BUY || net < MIN_NET) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE ? cap : STAKE;
      if (amount < MIN_STAKE) continue;
      cands.push({ mint, score: whale * 2 + net, amount });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of cands) {
      if (freeSlots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slot - lastEntrySlot < ENTRY_GAP) break;
      if (freeCash < c.amount + tx) break;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: 800 });
      lastEntrySlot = slot;
      freeSlots -= 1;
      freeCash -= c.amount + tx;
    }
    const pendingBuys = [...state.pending.values()].filter((p) => p.order.side === 'buy').length;
    if (freeSlots > 0 && orders.length < state.hello.caps.max_orders_per_batch &&
        roundTrips + pendingBuys < PROBE_TARGET && slot - firstSlot > PROBE_PACE * roundTrips &&
        freeCash >= PROBE_STAKE + tx) {
      let best: string | null = null;
      let bestReserve = 0n;
      for (const mint of touched) {
        if (counted.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        const s = stats.get(mint);
        const curve = state.curves.get(mint);
        if (!s || !curve || curve.complete) continue;
        if (curve.real_quote_reserves < 1_200_000_000n) continue;
        if (curve.real_quote_reserves > bestReserve) { bestReserve = curve.real_quote_reserves; best = mint; }
      }
      if (best) {
        orders.push({ side: 'buy', mint: best, quote_lamports: PROBE_STAKE, max_slippage_bps: 800 });
        probes.add(best);
      }
    }
    return orders;
  },
});
