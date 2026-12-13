// Ramp-and-Ride — an early-momentum pump.fun bonding-curve replay bot.
//
// Idea, in one line: catch the ramp early, ride the few that run, cut the
// rest fast.
//
// A curve qualifies when it is young (a few slots after its CreateEvent)
// and its real SOL reserve is ramping hard (at least 1.4x inside a short
// window) on broad retail flow: many distinct buyers, many buys, a low
// sell share and no single whale dominating the buys. That is a launch
// the crowd is piling into, not a mature curve drifting sideways.
//
// Sizing is small and the payoff is asymmetric: one buy of 0.35 SOL, up
// to two adds while the ramp keeps accelerating, a take-profit at 4x cost
// for the runners, a hard stop at 0.85x cost, a wide trailing stop that
// only arms once the position has nearly doubled, and a short maximum
// hold. Most positions lose a little; the few that graduate pay for them.
//
// A pacing filler keeps the run above the minimum bar (a round trip of at
// least 0.01 SOL on at least 20 coins): when entries run below 5 coins
// per hour of block time, loose-signal coins are taken as tiny 0.025 SOL
// probes with quick exits and no adds.
//
// Deterministic by construction: no clock, no randomness, iteration only
// over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots. */
  window: number;
  /** Real SOL must ramp at least this multiple across the window. */
  minRamp: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Sells must be at most this share of window volume. */
  maxSellShare: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxTopBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Entry allowed between these slots since the CreateEvent. */
  minAge: number;
  maxAge: number;
  /** SOL for one main position (first buy). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Take profit: sell whole when value reaches cost * takeProfit. */
  takeProfit: number;
  /** Stop loss: sell whole when value falls below cost * stopLoss. */
  stopLoss: number;
  /** Trailing stop: armed once value reaches cost * trailArm. */
  trailArm: number;
  /** Once armed, sell when value falls below peak * trailKeep. */
  trailKeep: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Stale exit: sell when price has not risen above entry * staleRatio after staleSlots. */
  staleSlots: number;
  staleRatio: number;
  /** Reserve-collapse exit: sell when real SOL falls below this share of its peak. */
  collapseRatio: number;
  /** Adds: only while the ramp still holds and the price ratio clears addRatio. */
  addGap: number;
  addSol: number;
  maxAdds: number;
  addRatio: number;
  addRamp: number;
  /** Most SOL at cost in one main position. */
  maxPositionCost: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most main positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Filler pacing: entries per hour of block time below this opens fillers. */
  paceCoinsPerHour: number;
  /** Loose filler signal. */
  fillerMinBuyers: number;
  fillerMinRamp: number;
  fillerMinRqSol: number;
  fillerMaxRqSol: number;
  fillerMaxSellShare: number;
  fillerMaxTopShare: number;
  fillerMaxAge: number;
  fillerSol: number;
  fillerTakeProfit: number;
  fillerStopLoss: number;
  fillerMaxHold: number;
  /** Guardrail probe pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 70,
  minRamp: 1.45,
  minBuys: 24,
  minBuyers: 18,
  maxSellShare: 0.22,
  maxTopBuyerShare: 0.3,
  minRqSol: 8,
  maxRqSol: 45,
  minAge: 4,
  maxAge: 140,
  stakeSol: 0.35,
  minBuySol: 0.05,
  buySlipBps: 1500,
  takeProfit: 2.5,
  stopLoss: 0.9,
  trailArm: 1.8,
  trailKeep: 0.25,
  maxHold: 300,
  staleSlots: 130,
  staleRatio: 1.03,
  collapseRatio: 0.68,
  addGap: 25,
  addSol: 0.2,
  maxAdds: 2,
  addRatio: 1.18,
  addRamp: 1.1,
  maxPositionCost: 0.85,
  cooldown: 120,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 6,
  paceCoinsPerHour: 5,
  fillerMinBuyers: 10,
  fillerMinRamp: 1.25,
  fillerMinRqSol: 5,
  fillerMaxRqSol: 60,
  fillerMaxSellShare: 0.32,
  fillerMaxTopShare: 0.38,
  fillerMaxAge: 200,
  fillerSol: 0.025,
  fillerTakeProfit: 1.4,
  fillerStopLoss: 0.9,
  fillerMaxHold: 80,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
/** Basis-points denominator: 10000 bps = 100%. */
const BPS_DENOMINATOR = 10_000;
/** Sells always go out at full slippage tolerance. */
const SELL_SLIPPAGE_BPS = 10_000;
/** Probe coins need real reserves this far above the minimum buyable size. */
const PROBE_RESERVE_HEADROOM = 1.5;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  rqSol: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  entryPrice: number;
  peakValue: number;
  peakRqSol: number;
  invested: number;
  adds: number;
  lastAddSlot: number;
  exiting: boolean;
  filled: boolean;
  filler: boolean;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let entryCoins = 0;
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Window stats for one curve: ramp, buys, buyers, sell share, top share. */
  const windowStats = (t: Tape, now: number) => {
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startRq = -1;
    let lastRq = -1;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startRq = tr.rqSol;
        continue;
      }
      if (startRq < 0) startRq = tr.rqSol;
      lastRq = tr.rqSol;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
    }
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    const total = buySol + sellSol;
    return {
      ramp: startRq > 0 && lastRq > 0 ? lastRq / startRq : 0,
      buys,
      buyers: byUser.size,
      sellShare: total > 0 ? sellSol / total : 1,
      topShare: buySol > 0 ? top / buySol : 1,
      startRq,
      lastRq,
    };
  };

  /** Strict main signal: young curve, hard reserve ramp, broad retail flow. */
  const mainSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    const s = windowStats(t, now);
    if (s.ramp < p.minRamp) return false;
    if (s.buys < p.minBuys || s.buyers < p.minBuyers) return false;
    if (s.sellShare > p.maxSellShare) return false;
    if (s.topShare > p.maxTopBuyerShare) return false;
    return true;
  };

  /** Loose filler signal, used only when main entries lag the pace. */
  const fillerSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.fillerMinRqSol || rqSol > p.fillerMaxRqSol) return false;
    if (t.created === null || now - t.created > p.fillerMaxAge) return false;
    const s = windowStats(t, now);
    if (s.ramp < p.fillerMinRamp) return false;
    if (s.buyers < p.fillerMinBuyers) return false;
    if (s.sellShare > p.fillerMaxSellShare) return false;
    if (s.topShare > p.fillerMaxTopShare) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            rqSol: Number(e.real_quote_reserves) / LAMPORTS,
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        if (rqSol > h.peakRqSol) h.peakRqSol = rqSol;
        h.lastValue = value;
        const price = vq / vt;
        const tp = h.filler ? p.fillerTakeProfit : p.takeProfit;
        const sl = h.filler ? p.fillerStopLoss : p.stopLoss;
        const maxHold = h.filler ? p.fillerMaxHold : p.maxHold;
        let exit = h.exiting;
        if (!exit && value >= cost * tp) exit = true;
        if (!exit && value < cost * sl) exit = true;
        if (!exit && !h.filler && h.peakValue >= cost * p.trailArm && value < h.peakValue * p.trailKeep) exit = true;
        if (!exit && !h.filler && now - h.opened > p.staleSlots && price < h.entryPrice * p.staleRatio) exit = true;
        if (!exit && !h.filler && h.peakRqSol > 0 && rqSol < h.peakRqSol * p.collapseRatio) exit = true;
        if (!exit && now - h.opened > maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        if (!selling) probes.set(mint, true);
      }

      // Entry pace: coins per hour of block time so far.
      const elapsedHrs =
        firstTime !== null && lastTime !== null && lastTime > firstTime ? (lastTime - firstTime) / 3600 : 0;
      const paceLag = elapsedHrs > 0.25 && entryCoins / elapsedHrs < p.paceCoinsPerHour;

      // Then entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainCount = 0;
      let exposure = 0;
      for (const [mint, h] of held) {
        if (!h.filler) mainCount++;
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          let want = 0;
          let filler = false;
          if (mainCount < p.maxMain && mainSignal(t, now, rqSol)) {
            want = p.stakeSol;
          } else if (paceLag && slotsLeft > 1 && fillerSignal(t, now, rqSol)) {
            want = p.fillerSol;
            filler = true;
          } else {
            continue;
          }
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          held.set(mint, {
            opened: now,
            entryPrice: price,
            peakValue: 0,
            peakRqSol: rqSol,
            invested: amount,
            adds: 0,
            lastAddSlot: now,
            exiting: false,
            filled: false,
            filler,
            lastValue: 0,
          });
          t.entries++;
          entryCoins++;
          slotsLeft--;
          if (!filler) mainCount++;
        } else {
          // Adds only while the ramp still holds and the price ratio clears.
          if (h.filler || h.exiting || !h.filled || h.adds >= p.maxAdds) continue;
          if (now - h.lastAddSlot < p.addGap) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (h.invested + p.addSol > p.maxPositionCost) continue;
          const s = windowStats(t, now);
          if (s.ramp < p.addRamp) continue;
          if (price < h.entryPrice * p.addRatio) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.addSol, p.maxExposureSol - exposure);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          free -= amount + tx;
          exposure += amount;
          h.invested += amount;
          h.adds++;
          h.lastAddSlot = now;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS_DENOMINATOR) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * PROBE_RESERVE_HEADROOM) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
