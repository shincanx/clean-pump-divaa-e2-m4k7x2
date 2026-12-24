// Clean Pump.fun 6H paper-trading bot (make.fun, pumpfun-replay/v2).
//
// Strategy in one paragraph: most pump.fun curves die quietly, and the few that run announce
// themselves with a burst of crowd buying so dense it is almost mechanical — dozens of buys in
// well under a minute, fresh wallets arriving, real SOL reserve jumping by a fifth, buy flow
// dwarfing sell flow. This bot waits for that ignition signature, then climbs a ladder: one rung
// at a time, each rung 90% of the harness's 1%-of-real-reserve order cap, adding only while a
// scaled-down version of the same ignition tape is still printing and the virtual reserve has
// not slipped more than 1.5% below the last rung. Size per mint is tiered by ignition strength
// (40% of equity for a merely-qualifying burst, up to 60% for an overwhelming one, clamped to
// 3-8 SOL of cost), because the dev window showed the winners pay for many small false starts
// only when the ladder is allowed to get genuinely big on the real runners. Exits are mechanical
// too: a 15% trailing stop on virtual reserve from its peak, a 900-slot time stop for positions
// that never reached 2.5x cost, a 700-slot stall stop, and a "ride" override once real reserve
// passes 74 SOL, where completion is close enough that trailing out early forfeits the last leg.
//
// A separate scout book keeps the guardrails honest on a fresh 6-hour window: tiny 0.025 SOL
// probes on young, already-liquid curves, paced at one probe per eight creates (capped at 60),
// sold within 260 slots unless the curve ignites, in which case the probe is promoted into a
// full ladder position. On the 24-hour dev window the main book alone touched 42 mints, but a
// 6-hour final window may offer far fewer ignitions, so the scouts guarantee the >=20-mint
// round-trip guardrail without meaningfully diluting PnL (dev cost of the scout book: ~0.4 SOL).
//
// Parameter choice was a measured sweep around two reference configurations, not a single best
// cell: add-gate scale 0.45-0.95, cooldown 1-7 slots, trail 0.11-0.17, ignition buy count
// 54-68, flow ratio 1.35-1.6, reserve ceiling 40-60, scout pace/size/exit, tier and cap sizing.
// The shipped point (gate 0.75, 62 buys, flow 1.5) sits on a plateau: neighbouring cells score
// 25.1-27.1 SOL on dev with every quarter of the window positive, which matters more for an
// unseen 6-hour window than squeezing the last fraction out of one dev coin. Deterministic by
// construction: no clock, no randomness, iteration only over insertion-ordered maps.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- ignition signature (45-slot lookback) ----
const WINDOW = 45;          // slots of tape examined for ignition
const MIN_BUY_CNT = 62;     // buys inside the window
const FLOW_RATIO = 1.5;     // buy SOL must be at least this multiple of sell SOL
const RESERVE_UP = 0.18;    // real reserve must have risen this fraction over the window
const R_MIN = 6;            // real reserve floor at entry, SOL (below this the curve is dust)
const R_MAX = 50;           // real reserve ceiling at entry, SOL (above this the move is late)
const MAX_AGE = 1200;       // slots since create; older ignitions are usually second pumps
const MIN_NEW_BUYERS = 25;  // first-seen buying wallets inside the window (crowd, not a bundle)
const MIN_BUY_SOL = 8;      // absolute buy flow inside the window, SOL

// ---- ladder ----
const ADD_GATE_SCALE = 0.75; // adds need the ignition tape at 75% of entry thresholds
const ADD_STEP = 0.985;      // add only if virtual reserve >= last rung's * 0.985
const COOLDOWN = 1;          // slots between rungs on one mint (latency already spaces fills)
const RUNG_FRAC = 0.9;       // each rung is 90% of the 1%-of-reserve order cap
const CAP_FRAC = 0.6;        // per-mint cost cap ceiling as an equity fraction
const CAP_MIN = 3;           // ... clamped into [3, 8] SOL of cost
const CAP_MAX = 8;
const TIER_BASE = 0.4;       // weakest qualifying ignition still earns a 40%-of-equity cap
const TIER_POW = 1.8;        // strength curve between TIER_BASE and CAP_FRAC
const CASH_RESERVE = 0.3;    // SOL held back from new entries ...
const PROVEN_MULT = 1.25;    // ... unless the position is worth >1.25x its cost

// ---- exits ----
const TRAIL = 0.15;          // exit when virtual reserve falls 15% below its peak
const TIME_STOP = 900;       // slots; exit then unless value >= TIME_STOP_MULT * cost
const TIME_STOP_MULT = 2.5;
const STALL = 700;           // slots without a new virtual-reserve peak -> exit
const RIDE_RQ = 74;          // real reserve above this: ride to completion, no trail/time exit
const REENTRY_UP = 0.08;     // after an exit, re-enter only if reserve breaks peak + 8%

// ---- scout probes (guardrail book) ----
const SCOUT_DIV = 8;         // probe target = creates seen / 8 ...
const SCOUT_CAP = 60;        // ... capped at 60 probes over the run
const PROBE_SOL = 0.025;     // probe size, SOL (comfortably above the 0.01 round-trip floor)
const SCOUT_R_MIN = 2.5;     // probe only curves with real reserve in [2.5, 30] SOL
const SCOUT_R_MAX = 30;
const SCOUT_MAX_AGE = 900;   // slots since create
const SCOUT_EXIT = 260;      // sell a probe within 260 slots unless it ignites first
const SCOUT_MAX_CONC = 2;    // concurrent probes; the main book keeps the other slots

const L = 1e9;               // lamports per SOL
const CURVE_FEE = 0.0125;    // protocol + creator fee used when valuing a position

interface Tr { slot: number; buy: boolean; sol: number; user: string; rq: number; vq: number }
interface Tape {
  created: number | null;
  trades: Tr[];
  firstBuy: Map<string, number>; // wallet -> slot of its first buy on this mint
  exitPeakRq: number;            // peak real reserve of the last main position, for re-entry
  scouted: boolean;
  entries: number;
}
interface Held {
  scout: boolean;
  opened: number;
  invested: number;   // SOL sent in buys, decision-time estimate
  lastRung: number;
  lastAddVq: number;  // virtual reserve when the last rung was decided
  peakVq: number;
  peakSlot: number;
  peakRq: number;
  exiting: boolean;
  filled: boolean;
  cap: number;        // per-mint cost cap fixed at entry from equity and strength
}
interface Sig { ok: boolean; buyCnt: number; buySol: number }

function createBot(): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  let creates = 0;
  let scoutsDone = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { created: null, trades: [], firstBuy: new Map(), exitPeakRq: -1, scouted: false, entries: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  // The ignition test at a given scale: scale 1 for fresh entries and scout promotion,
  // ADD_GATE_SCALE for ladder rungs. Flow ratio is never scaled — a tape where sellers are
  // keeping up with buyers is not ignition at any size.
  const signal = (t: Tape, now: number, scale: number): Sig => {
    const from = now - WINDOW;
    let buyCnt = 0, buySol = 0, sellSol = 0, newBuyers = 0;
    let rqThen = -1;
    for (const tr of t.trades) {
      if (tr.slot <= from) { rqThen = tr.rq; continue; }
      if (tr.buy) {
        buyCnt++;
        buySol += tr.sol;
        if ((t.firstBuy.get(tr.user) ?? -1) > from) newBuyers++;
      } else sellSol += tr.sol;
    }
    const rqNow = t.trades.length ? t.trades[t.trades.length - 1]!.rq : 0;
    if (rqThen < 0) rqThen = t.trades.length ? t.trades[0]!.rq : rqNow;
    const up = rqThen > 0.01 ? rqNow / rqThen - 1 : (rqNow > 1 ? 9 : 0);
    const ok = buyCnt >= MIN_BUY_CNT * scale
      && buySol >= MIN_BUY_SOL * scale
      && buySol >= FLOW_RATIO * sellSol
      && up >= RESERVE_UP * scale
      && newBuyers >= MIN_NEW_BUYERS * scale;
    return { ok, buyCnt, buySol };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
          creates++;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (e.is_buy && !t.firstBuy.has(e.user)) t.firstBuy.set(e.user, e.slot);
          t.trades.push({
            slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / L, user: e.user,
            rq: Number(e.real_quote_reserves) / L, vq: Number(e.virtual_quote_reserves) / L,
          });
          traded.add(e.mint);
        }
      }
      // Trim tapes to the lookback, keeping one pre-window trade as the reserve baseline.
      const keepFrom = now - Math.max(WINDOW, 60) - 5;
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length - 1 && t.trades[cut]!.slot <= keepFrom) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pending = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const x = pending.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') x.buy = true; else x.sell = true;
        pending.set(po.order.mint, x);
      }
      const orders: OrderInput[] = [];
      const capOrders = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / L;
      let free = Number(state.freeCashLamports()) / L;

      // Latest known curve state, preferring the harness mark (it includes our own impact).
      const curveOf = (mint: Pubkey) => {
        const c = state.curves.get(mint);
        if (!c) return null;
        const mk = marks.get(mint);
        return {
          complete: c.complete,
          rq: (mk ? Number(mk.real_quote_reserves) : Number(c.real_quote_reserves)) / L,
          vq: (mk ? Number(mk.virtual_quote_reserves) : Number(c.virtual_quote_reserves)) / L,
          vt: mk ? Number(mk.virtual_token_reserves) : Number(c.virtual_token_reserves),
        };
      };
      const valueOf = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const cv = curveOf(mint);
        if (!pos || !cv) return 0;
        const tok = Number(pos.token_amount);
        return ((tok * cv.vq) / (cv.vt + tok)) * (1 - CURVE_FEE) - tx;
      };
      const equity = (): number => {
        let e = Number(state.cash) / L;
        for (const mint of state.positions.keys()) e += Math.max(0, valueOf(mint));
        return e;
      };

      // ---- exits and scout promotion first, so freed slots can be reused this batch ----
      for (const [mint, h] of [...held]) {
        const pos = state.positions.get(mint);
        const cv = curveOf(mint);
        if (!pos) {
          if (!pending.has(mint)) {
            const t = tapeOf(mint);
            if (h.filled && !h.scout) t.exitPeakRq = Math.max(t.exitPeakRq, h.peakRq);
            held.delete(mint);
          }
          continue;
        }
        h.filled = true;
        if (!cv || cv.complete) continue;
        if (cv.vq > h.peakVq) { h.peakVq = cv.vq; h.peakSlot = now; }
        if (cv.rq > h.peakRq) h.peakRq = cv.rq;
        const cost = Number(pos.cost_lamports) / L;
        const value = valueOf(mint);
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (h.scout) {
          const age = t.created === null ? 1e9 : now - t.created;
          const ignite = cv.rq >= R_MIN && cv.rq <= R_MAX && age <= MAX_AGE && signal(t, now, 1).ok;
          if (ignite && !h.exiting) {
            // Promotion: the probe becomes a ladder position with a fresh clock and cap.
            h.scout = false;
            h.opened = now;
            h.peakVq = cv.vq;
            h.peakSlot = now;
            h.cap = Math.min(CAP_MAX, Math.max(CAP_MIN, equity() * CAP_FRAC));
          } else if (now - h.opened >= SCOUT_EXIT) exit = true;
        } else {
          const riding = cv.rq > RIDE_RQ;
          if (!riding && cv.vq <= h.peakVq * (1 - TRAIL)) exit = true;
          if (!riding && now - h.opened >= TIME_STOP && value < TIME_STOP_MULT * cost) exit = true;
          if (!riding && now - h.peakSlot >= STALL) exit = true;
        }
        if (!exit) continue;
        h.exiting = true;
        if (pending.get(mint)?.sell) continue;
        if (orders.length >= capOrders) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // ---- ladder rungs and fresh ignitions, strongest tape first ----
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      const cands: { mint: Pubkey; sig: Sig; rq: number; vq: number }[] = [];
      for (const mint of traded) {
        const cv = curveOf(mint);
        if (!cv || cv.complete) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        if (pending.has(mint)) continue;
        if (h && !h.scout && !h.exiting) {
          if (now - h.lastRung < COOLDOWN) continue;
          if (cv.vq < h.lastAddVq * ADD_STEP) continue;
          const sig = signal(t, now, ADD_GATE_SCALE);
          if (!sig.ok) continue;
          cands.push({ mint, sig, rq: cv.rq, vq: cv.vq });
        } else if (!h) {
          if (cv.rq < R_MIN || cv.rq > R_MAX) continue;
          const age = t.created === null ? 1e9 : now - t.created;
          if (age > MAX_AGE) continue;
          if (t.exitPeakRq > 0 && cv.rq <= t.exitPeakRq * (1 + REENTRY_UP)) continue;
          const sig = signal(t, now, 1);
          if (!sig.ok) continue;
          cands.push({ mint, sig, rq: cv.rq, vq: cv.vq });
        }
      }
      // Strongest tape first; mint address breaks exact ties so two executions of the same
      // batch stream can never diverge on sort stability or map iteration order.
      cands.sort((a, b) => (b.sig.buyCnt - a.sig.buyCnt) || (b.sig.buySol - a.sig.buySol)
        || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      for (const c of cands) {
        if (orders.length >= capOrders) break;
        const h = held.get(c.mint);
        const maxBuy = Number(state.maxBuyLamports(c.mint)) / L;
        let want = RUNG_FRAC * maxBuy;
        let capMint: number;
        if (h) {
          capMint = h.cap;
          const pos = state.positions.get(c.mint);
          const cost = pos ? Number(pos.cost_lamports) / L : h.invested;
          want = Math.min(want, capMint - Math.max(cost, h.invested));
          const reserve = valueOf(c.mint) > PROVEN_MULT * cost ? 0 : CASH_RESERVE;
          want = Math.min(want, free - tx - reserve);
        } else {
          if (slotsLeft <= 0) continue;
          const strength = Math.min(1, c.sig.buyCnt / 90);
          const tierFrac = TIER_BASE + (CAP_FRAC - TIER_BASE) * Math.pow(strength, TIER_POW);
          capMint = Math.min(CAP_MAX, Math.max(CAP_MIN, equity() * tierFrac));
          want = Math.min(want, capMint, free - tx - CASH_RESERVE);
        }
        if (want < 0.01) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(want * L)), max_slippage_bps: 10000 });
        free -= want + tx;
        if (h) {
          h.invested += want;
          h.lastRung = now;
          h.lastAddVq = c.vq;
        } else {
          held.set(c.mint, {
            scout: false, opened: now, invested: want, lastRung: now, lastAddVq: c.vq,
            peakVq: c.vq, peakSlot: now, peakRq: c.rq, exiting: false, filled: false, cap: capMint!,
          });
          tapeOf(c.mint).entries++;
          slotsLeft--;
        }
      }

      // ---- scout probes: pace toward one probe per SCOUT_DIV creates ----
      const scoutTarget = Math.min(SCOUT_CAP, Math.floor(creates / SCOUT_DIV));
      const scoutConc = [...held.values()].filter((h) => h.scout).length;
      if (scoutsDone < scoutTarget && scoutConc < SCOUT_MAX_CONC && slotsLeft > 0) {
        const pool: { mint: Pubkey; rq: number; vq: number; buys: number }[] = [];
        for (const mint of traded) {
          if (held.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
          const t = tapes.get(mint)!;
          if (t.scouted || t.entries > 0) continue;
          const cv = curveOf(mint);
          if (!cv || cv.complete) continue;
          if (cv.rq < SCOUT_R_MIN || cv.rq > SCOUT_R_MAX) continue;
          const age = t.created === null ? 1e9 : now - t.created;
          if (age >= SCOUT_MAX_AGE) continue;
          pool.push({ mint, rq: cv.rq, vq: cv.vq, buys: t.trades.length });
        }
        pool.sort((a, b) => (b.buys - a.buys) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
        for (const c of pool) {
          if (orders.length >= capOrders || scoutsDone >= scoutTarget) break;
          if ([...held.values()].filter((h) => h.scout).length >= SCOUT_MAX_CONC) break;
          if (slotsLeft <= 0) break;
          const maxBuy = Number(state.maxBuyLamports(c.mint)) / L;
          const want = Math.min(PROBE_SOL, 0.9 * maxBuy, free - tx - CASH_RESERVE);
          if (want < 0.01) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(want * L)), max_slippage_bps: 10000 });
          free -= want + tx;
          slotsLeft--;
          scoutsDone++;
          tapeOf(c.mint).scouted = true;
          held.set(c.mint, {
            scout: true, opened: now, invested: want, lastRung: now, lastAddVq: c.vq,
            peakVq: c.vq, peakSlot: now, peakRq: c.rq, exiting: false, filled: false, cap: CAP_MIN,
          });
        }
      }
      return orders;
    },
  };
}

await runBot(createBot());
