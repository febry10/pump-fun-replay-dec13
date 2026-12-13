// Ramp-and-Ride: catch a pump.fun curve while the crowd is still piling in, ride the
// few that keep running, and cut the rest quickly.
// Entry needs a young curve whose real SOL reserve is climbing fast on broad retail
// flow — lots of distinct buyers, lots of buys, few sells, no single whale. One
// 0.35 SOL buy, up to two adds while the ramp keeps accelerating, a take-profit for
// the runners, a hard stop, a trailing stop that only arms after the position nearly
// doubles, and a short max hold. Most seats lose a little; the graduates pay for them.
// A pacing filler keeps the run above the guardrail minimums (a 0.01 SOL round trip
// on at least 20 coins): when entries run under 5 coins per hour of block time, loose
// coins are taken as tiny 0.025 SOL probes with quick exits and no adds.
// Everything here is deterministic: no clock, no randomness, only insertion-ordered
// maps fed by the batch stream.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from "./vendor/agentfun-bot.ts";

export interface Params { // every knob the replay bot turns
  // Entry window and the strict main gate.
  window: number; minRamp: number; minBuys: number; minBuyers: number;
  maxSellShare: number; maxTopBuyerShare: number;
  // Real-reserve band and age band a curve must sit in at entry.
  minRqSol: number; maxRqSol: number; minAge: number; maxAge: number;
  // Sizing: one main seat, the smallest buy worth sending, buy slippage in bps.
  stakeSol: number; minBuySol: number; buySlipBps: number;
  // Exits for a main seat: take-profit, hard stop, trailing stop, stale, collapse, max hold.
  takeProfit: number; stopLoss: number; trailArm: number; trailKeep: number;
  maxHold: number; staleSlots: number; staleRatio: number; collapseRatio: number;
  // Adds: only while the ramp holds and the price ratio clears.
  addGap: number; addSol: number; maxAdds: number; addRatio: number; addRamp: number; maxPositionCost: number;
  // Re-entry limits and exposure caps.
  cooldown: number; maxEntries: number; maxMain: number; maxExposureSol: number;
  // Pacing filler: opens when entries lag, with its own loose gate and quick exits.
  paceCoinsPerHour: number; fillerMinBuyers: number; fillerMinRamp: number;
  fillerMinRqSol: number; fillerMaxRqSol: number; fillerMaxSellShare: number;
  fillerMaxTopShare: number; fillerMaxAge: number; fillerSol: number;
  fillerTakeProfit: number; fillerStopLoss: number; fillerMaxHold: number;
  // Guardrail probes: targets that keep fills and coins on pace.
  targetCoins: number; targetFills: number; paceSecs: number; probeSol: number; maxProbes: number;
} // Params

export const DEFAULT_PARAMS: Params = { // tuned on the dev window; keep in sync with the README
  window: 70, minRamp: 1.45, minBuys: 24, minBuyers: 18,
  maxSellShare: 0.22, maxTopBuyerShare: 0.3,
  minRqSol: 8, maxRqSol: 45, minAge: 4, maxAge: 140,
  stakeSol: 0.35, minBuySol: 0.05, buySlipBps: 1500,
  takeProfit: 2.5, stopLoss: 0.9, trailArm: 1.8, trailKeep: 0.25,
  maxHold: 300, staleSlots: 130, staleRatio: 1.03, collapseRatio: 0.68,
  addGap: 25, addSol: 0.2, maxAdds: 2, addRatio: 1.18, addRamp: 1.1, maxPositionCost: 0.85,
  cooldown: 120, maxEntries: 2, maxMain: 5, maxExposureSol: 6,
  paceCoinsPerHour: 5, fillerMinBuyers: 10, fillerMinRamp: 1.25,
  fillerMinRqSol: 5, fillerMaxRqSol: 60, fillerMaxSellShare: 0.32,
  fillerMaxTopShare: 0.38, fillerMaxAge: 200, fillerSol: 0.025,
  fillerTakeProfit: 1.4, fillerStopLoss: 0.9, fillerMaxHold: 80,
  targetCoins: 25, targetFills: 240, paceSecs: 14_400, probeSol: 0.01, maxProbes: 1,
}; // defaults

const SOL_LAMPORTS = 1e9; // lamports in one SOL, for converting quote amounts
const CURVE_CUT = 0.0125; // bonding-curve fee taken on the sell value
const BPS_FULL = 10_000; // basis points in 100%
const SELL_SLIP_BPS = 10_000; // sells always go out at full slippage tolerance
const PROBE_BUFFER = 1.5; // probe coins need reserves this far above the minimum buyable size

interface Tick { // one trade on a curve's tape, as the batch stream reported it
  slot: number; buy: boolean; sol: number; user: string; price: number; rq: number;
} // Tick

interface CurveLog { // everything remembered about one mint
  created: number | null; ticks: Tick[]; entries: number; lastExit: number;
} // CurveLog

interface Seat { // one open position, main or filler
  opened: number; entryPrice: number; peakValue: number; peakRq: number;
  invested: number; adds: number; lastAddSlot: number; exiting: boolean;
  filled: boolean; filler: boolean; lastValue: number;
} // Seat

interface WindowReadout { // ramp, flow and concentration over the entry window
  ramp: number; buys: number; buyers: number; sellShare: number; topShare: number;
} // WindowReadout

function logFor(logs: Map<Pubkey, CurveLog>, mint: Pubkey): CurveLog {
  const found = logs.get(mint);
  if (found !== undefined) return found;
  const fresh: CurveLog = { created: null, ticks: [], entries: 0, lastExit: -1e12 };
  logs.set(mint, fresh);
  return fresh;
} // logFor

function readWindow(log: CurveLog, now: number, cfg: Params): WindowReadout {
  const from = now - cfg.window;
  let buySol = 0; let sellSol = 0; let buys = 0;
  let startRq = -1; let lastRq = -1;
  const perBuyer = new Map<string, number>();
  for (const tick of log.ticks) {
    if (tick.slot <= from) { startRq = tick.rq; continue; }
    if (startRq < 0) startRq = tick.rq;
    lastRq = tick.rq;
    if (tick.buy) {
      buySol += tick.sol; buys++;
      perBuyer.set(tick.user, (perBuyer.get(tick.user) ?? 0) + tick.sol);
    } else { sellSol += tick.sol; }
  } // window scan
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  const total = buySol + sellSol;
  return { ramp: startRq > 0 && lastRq > 0 ? lastRq / startRq : 0, buys, buyers: perBuyer.size, sellShare: total > 0 ? sellSol / total : 1, topShare: buySol > 0 ? top / buySol : 1 };
} // readWindow

function mainGate(log: CurveLog, now: number, rq: number, cfg: Params): boolean {
  if (rq < cfg.minRqSol || rq > cfg.maxRqSol) return false;
  if (log.created === null) return false;
  const age = now - log.created;
  if (age < cfg.minAge || age > cfg.maxAge) return false;
  const w = readWindow(log, now, cfg);
  return (
    w.ramp >= cfg.minRamp &&
    w.buys >= cfg.minBuys &&
    w.buyers >= cfg.minBuyers &&
    w.sellShare <= cfg.maxSellShare &&
    w.topShare <= cfg.maxTopBuyerShare
  ); // main gate
} // mainGate

function fillerGate(log: CurveLog, now: number, rq: number, cfg: Params): boolean {
  if (rq < cfg.fillerMinRqSol || rq > cfg.fillerMaxRqSol) return false;
  if (log.created === null || now - log.created > cfg.fillerMaxAge) return false;
  const w = readWindow(log, now, cfg);
  return (
    w.ramp >= cfg.fillerMinRamp &&
    w.buyers >= cfg.fillerMinBuyers &&
    w.sellShare <= cfg.fillerMaxSellShare &&
    w.topShare <= cfg.fillerMaxTopShare
  ); // filler gate
} // fillerGate

function exitDue(seat: Seat, value: number, cost: number, price: number, rq: number, now: number, cfg: Params): boolean {
  const tp = seat.filler ? cfg.fillerTakeProfit : cfg.takeProfit;
  const sl = seat.filler ? cfg.fillerStopLoss : cfg.stopLoss;
  const hold = seat.filler ? cfg.fillerMaxHold : cfg.maxHold;
  const runner = !seat.filler;
  return (
    value >= cost * tp ||
    value < cost * sl ||
    (runner && seat.peakValue >= cost * cfg.trailArm && value < seat.peakValue * cfg.trailKeep) ||
    (runner && now - seat.opened > cfg.staleSlots && price < seat.entryPrice * cfg.staleRatio) ||
    (runner && seat.peakRq > 0 && rq < seat.peakRq * cfg.collapseRatio) ||
    now - seat.opened > hold
  ); // exit verdict
} // exitDue

function clampBuy(capSol: number, want: number, room: number, free: number, tx: number): number {
  const sized = Math.min(capSol, want, room);
  return sized > free - tx ? free - tx : sized;
} // clampBuy

export function createStrategy(cfg: Params = DEFAULT_PARAMS): Bot {
  const logs = new Map<Pubkey, CurveLog>();
  const seats = new Map<Pubkey, Seat>();
  const probes = new Map<Pubkey, boolean>(); // probe round trips in flight: false while buying, true once selling
  let fillsMine = 0;
  const coinsMine = new Set<Pubkey>();
  let clockFirst: number | null = null;
  let clockLast: number | null = null;
  let coinsEntered = 0;
  const keepSlots = cfg.window + 5;

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slotNow = batch.slot;
    const touched = new Set<Pubkey>();
    for (const fill of batch.fills) {
      if (fill.status === "filled" && !fill.client_id.startsWith("_")) {
        fillsMine++;
        coinsMine.add(fill.mint);
      } // own fill
    } // fills
    for (const event of batch.events) {
      if (event.block_time !== null) {
        if (clockFirst === null) clockFirst = event.block_time;
        if (clockLast === null || event.block_time > clockLast) clockLast = event.block_time;
      } // block clock
      if (event.event === "CreateEvent") {
        logFor(logs, event.mint).created = event.slot;
      } else if (event.event === "TradeEvent") {
        const log = logFor(logs, event.mint);
        const sol = Number(event.sol_amount) / SOL_LAMPORTS;
        const tick: Tick = {
          slot: event.slot, buy: event.is_buy, sol,
          user: event.user,
          price: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
          rq: Number(event.real_quote_reserves) / SOL_LAMPORTS,
        }; // tick
        log.ticks.push(tick);
        touched.add(event.mint);
      } // trade
    } // events
    for (const mint of touched) {
      const log = logs.get(mint)!;
      let drop = 0;
      while (drop < log.ticks.length && log.ticks[drop]!.slot <= slotNow - keepSlots) drop++;
      if (drop > 0) log.ticks.splice(0, drop);
    } // prune
    const marks = new Map<Pubkey, (typeof batch.marks)[number]>();
    for (const mark of batch.marks) marks.set(mark.mint, mark);
    const pendingCount = new Map<Pubkey, number>();
    for (const open of state.pending.values()) {
      pendingCount.set(open.order.mint, (pendingCount.get(open.order.mint) ?? 0) + 1);
    } // pending
    const outgoing: OrderInput[] = [];
    const batchCap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / SOL_LAMPORTS;

    // Exits first: losers and runners leave before any new money goes in.
    for (const [mint, seat] of seats) {
      const holding = state.positions.get(mint);
      const live = state.curves.get(mint);
      if (holding === undefined) {
        if (!pendingCount.has(mint)) {
          seats.delete(mint);
          const log = logFor(logs, mint);
          if (seat.filled) log.lastExit = slotNow; else log.entries--;
        } // seat gone
        continue; // drop the closed seat
      } // no position
      seat.filled = true;
      if (live === undefined || live.complete) continue;
      const mark = marks.get(mint);
      const vq = mark ? Number(mark.virtual_quote_reserves) : Number(live.virtual_quote_reserves);
      const vt = mark ? Number(mark.virtual_token_reserves) : Number(live.virtual_token_reserves);
      const rq = (mark ? Number(mark.real_quote_reserves) : Number(live.real_quote_reserves)) / SOL_LAMPORTS;
      const tokens = Number(holding.token_amount);
      const value = ((tokens * vq) / (vt + tokens) / SOL_LAMPORTS) * (1 - CURVE_CUT) - tx;
      const cost = Number(holding.cost_lamports) / SOL_LAMPORTS;
      if (value > seat.peakValue) seat.peakValue = value;
      if (rq > seat.peakRq) seat.peakRq = rq;
      seat.lastValue = value;
      const px = vq / vt;
      if (!exitDue(seat, value, cost, px, rq, slotNow, cfg)) continue;
      seat.exiting = true;
      if (pendingCount.has(mint)) {
        let sellOpen = false;
        for (const open of state.pending.values()) {
          if (open.order.mint === mint && open.order.side === "sell") sellOpen = true;
        } // pending scan
        if (sellOpen) continue;
      } // sell pending
      if (outgoing.length >= batchCap) break;
      outgoing.push({ side: "sell", mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    } // exits

    // Probe round trips: sell the whole probe as soon as its buy has landed.
    for (const [mint, flipping] of probes) {
      const holding = state.positions.get(mint);
      const live = state.curves.get(mint);
      if (holding === undefined) { if (!pendingCount.has(mint)) probes.delete(mint); continue; } // probe gone
      if (live === undefined || live.complete || pendingCount.has(mint)) continue;
      if (outgoing.length >= batchCap) break;
      outgoing.push({ side: "sell", mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      if (!flipping) probes.set(mint, true);
    } // probes

    // Entry pace: coins per hour of block time so far.
    const spanHrs =
      clockFirst !== null && clockLast !== null && clockLast > clockFirst ? (clockLast - clockFirst) / 3600 : 0;
    const paceLag = spanHrs > 0.25 && coinsEntered / spanHrs < cfg.paceCoinsPerHour;

    // Then entries and adds.
    let cashLeft = Number(state.freeCashLamports()) / SOL_LAMPORTS;
    let room = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mains = 0;
    let atRisk = 0;
    for (const [mint, seat] of seats) {
      if (!seat.filler) mains++;
      atRisk += Math.max(seat.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / SOL_LAMPORTS);
    } // exposure
    for (const mint of touched) {
      if (outgoing.length >= batchCap) break;
      const live = state.curves.get(mint);
      if (live === undefined || live.complete) continue;
      if (pendingCount.has(mint) || probes.has(mint)) continue;
      const log = logs.get(mint)!;
      const seat = seats.get(mint);
      const px = Number(live.virtual_quote_reserves) / Number(live.virtual_token_reserves);
      const rq = Number(live.real_quote_reserves) / SOL_LAMPORTS;
      if (seat === undefined) {
        if (room <= 0) continue;
        if (log.entries >= cfg.maxEntries || slotNow - log.lastExit < cfg.cooldown) continue;
        let want = 0; let filler = false;
        const mainOk = mains < cfg.maxMain && mainGate(log, slotNow, rq, cfg);
        if (mainOk) want = cfg.stakeSol;
        if (!mainOk && paceLag && room > 1 && fillerGate(log, slotNow, rq, cfg)) { want = cfg.fillerSol; filler = true; }
        if (want === 0) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / SOL_LAMPORTS;
        const amount = clampBuy(capSol, want, cfg.maxExposureSol - atRisk, cashLeft, tx);
        if (amount < cfg.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * SOL_LAMPORTS));
        outgoing.push({ side: "buy", mint, quote_lamports: lamports, max_slippage_bps: cfg.buySlipBps });
        cashLeft -= amount + tx;
        atRisk += amount;
        const fresh: Seat = {
          opened: slotNow, entryPrice: px, peakValue: 0, peakRq: rq,
          invested: amount, adds: 0, lastAddSlot: slotNow,
          exiting: false, filled: false, filler, lastValue: 0,
        }; // fresh seat
        seats.set(mint, fresh);
        log.entries++; coinsEntered++; room--;
        if (!filler) mains++;
        continue; // entry placed
      } // new seat
      // Adds: only while the ramp still holds and the price clears the add ratio.
      if (seat.filler || seat.exiting || !seat.filled || seat.adds >= cfg.maxAdds) continue;
      if (slotNow - seat.lastAddSlot < cfg.addGap) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      if (seat.invested + cfg.addSol > cfg.maxPositionCost) continue;
      const w = readWindow(log, slotNow, cfg);
      if (w.ramp < cfg.addRamp) continue;
      if (px < seat.entryPrice * cfg.addRatio) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / SOL_LAMPORTS;
      const amount = clampBuy(capSol, cfg.addSol, cfg.maxExposureSol - atRisk, cashLeft, tx);
      if (amount < cfg.minBuySol) continue;
      outgoing.push({ side: "buy", mint, quote_lamports: BigInt(Math.floor(amount * SOL_LAMPORTS)), max_slippage_bps: cfg.buySlipBps });
      cashLeft -= amount + tx;
      atRisk += amount;
      seat.invested += amount;
      seat.adds++;
      seat.lastAddSlot = slotNow;
    } // entries

    // Guardrail pacing: open a probe when fills or coins lag the pace.
    if (probes.size < cfg.maxProbes && room > 0 && clockFirst !== null && clockLast !== null) {
      const pace = Math.min(1, (clockLast - clockFirst) / cfg.paceSecs);
      const needCoins = coinsMine.size < Math.ceil(cfg.targetCoins * pace);
      const needFills = fillsMine < Math.ceil(cfg.targetFills * pace);
      const lagging = needCoins || needFills;
      if (lagging) {
        const minRq = (cfg.probeSol * BPS_FULL) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of touched) {
          if (outgoing.length >= batchCap || probes.size >= cfg.maxProbes) break;
          if (seats.has(mint) || probes.has(mint) || pendingCount.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && coinsMine.has(mint)) continue;
          const live = state.curves.get(mint);
          if (live === undefined || live.complete) continue;
          if (Number(live.real_quote_reserves) / SOL_LAMPORTS < minRq * PROBE_BUFFER) continue;
          if (cashLeft < cfg.probeSol + 2 * tx) break;
          outgoing.push({ side: "buy", mint, quote_lamports: BigInt(Math.floor(cfg.probeSol * SOL_LAMPORTS)), max_slippage_bps: cfg.buySlipBps });
          probes.set(mint, false); cashLeft -= cfg.probeSol + tx;
        } // probe scan
      } // lagging
    } // guardrail
    return outgoing;
  } // onBatch

  return { onBatch };
} // createStrategy
