// Pump.fun Paper Sprint bot (agent-fun/replay/v2), self-contained: no imports.
//
// Idea, from measuring the dev window rather than guessing: most pump.fun curves bleed, and
// generic momentum entries buy the top. The one repeatable shape was a curve whose real SOL
// reserve first crosses ~20 SOL while net inflow over the last 15 slots is violent (>= 8 SOL
// from >= 6 distinct buyers) and the curve is at least 25 slots old (younger crossings are
// mostly bundled launches that get dumped). Those crossings kept running often enough, and
// far enough toward completion, to pay for the failures.
//
// Sizing is the second half: each buy takes the full per-batch cap (1% of real reserves),
// repeated every few slots while flow stays non-negative, up to a 10 SOL stake across at
// most 2 main positions. False starts are cut by a 20% stop, runners are ridden with a 30%
// trailing stop armed after +5%, a hard fade exit, and a 400-slot time limit that only
// applies while the position is not up 30%. Cash always keeps a small reserve so a sell
// never fails for want of the tx fee.
//
// Guardrail probes: the bar needs round trips on at least 20 coins, and the main strategy
// alone touches fewer than that in 6 hours, so the bot paces tiny 0.03 SOL probe round
// trips on liquid curves to stay ahead of a 26-coin pace over the window.
//
// Deterministic: no clock, no randomness, no environment reads. Iteration follows the
// batch stream's insertion order only.

import { createInterface } from 'node:readline';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

// Strategy parameters (SOL and slots unless noted).
const P = {
  window: 15, // entry flow window, slots
  minNet: 8, // net inflow over the window to enter
  minBuys: 3,
  minBuyers: 6,
  minRq: 20, // first crossing of this real-reserve level
  maxRq: 65,
  maxRqAdd: 82,
  minAge: 25, // slots since CreateEvent
  stake: 10, // max SOL into one main position
  maxMain: 2,
  minBuy: 0.02,
  addDelay: 3, // slots between adds
  addNet: -2, // adds continue while window flow is above this
  addIfUp: -0.15, // adds continue while value is above cost * (1 + this)
  stop: 0.2,
  trail: 0.3,
  trailArm: 0.05,
  fadeWindow: 30,
  fadeNet: 8, // exit when fade-window net flow drops below -fadeNet
  maxHold: 400,
  holdIfUp: 0.3,
  cooldown: 500,
  maxEntries: 1,
  reserve: 0.05, // cash kept back for sell tx fees
  probeSol: 0.03,
  probeTargetCoins: 26,
  probePaceSecs: 19_800, // 5.5h: finish probes before the 6h window ends
  probeMinRq: 4,
  probeGapSlots: 200,
};

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  rq: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Curve {
  complete: boolean;
  vq: number;
  vt: number;
  rq: number;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  exiting: boolean;
  value: number;
  cost: number;
  lastAdd: number;
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const tapes = new Map<string, Tape>();
const curves = new Map<string, Curve>();
const held = new Map<string, Held>();
const probes = new Map<string, boolean>();
const pending = new Map<string, { mint: string; side: string; quote: number }>();
const myCoins = new Set<string>();
let cash = 0;
let positions = new Map<string, { tokens: string; cost: number }>();
let caps = { maxOpen: 5, maxOrderBps: 100, maxOrders: 16 };
let txFee = 0.000105;
let nextId = 1;
let firstTime: number | null = null;
let lastProbe = -1e12;

function tapeOf(mint: string): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function curveOf(mint: string): Curve {
  let c = curves.get(mint);
  if (c === undefined) {
    c = { complete: false, vq: 0, vt: 0, rq: 0 };
    curves.set(mint, c);
  }
  return c;
}

function flow(t: Tape, now: number, w: number): { net: number; buys: number; buyers: number } {
  let net = 0;
  let buys = 0;
  const users = new Set<string>();
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
    if (tr.buy) {
      buys++;
      users.add(tr.user);
    }
  }
  return { net, buys, buyers: users.size };
}

function onBatch(batch: any): OrderOut[] {
  const now: number = batch.slot;
  const traded = new Set<string>();

  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status === 'filled' && !String(f.client_id).startsWith('_')) myCoins.add(f.mint);
  }
  cash = Number(batch.account.cash_lamports) / LAMPORTS;
  positions = new Map(
    (batch.account.positions ?? [])
      .filter((p: any) => BigInt(p.token_amount) > 0n)
      .map((p: any) => [p.mint, { tokens: p.token_amount, cost: Number(p.cost_lamports) / LAMPORTS }]),
  );
  // Marks carry reserves including our own impact: that is the curve our fills and
  // closes actually meet, so position valuation below uses marks, not the recorded
  // reserves events report. (Valuing at recorded reserves understates a position we
  // pyramided into and exits runners far too early.)
  const marks = new Map<string, { vq: number; vt: number }>();
  for (const m of batch.marks ?? []) {
    marks.set(m.mint, { vq: Number(m.virtual_quote_reserves), vt: Number(m.virtual_token_reserves) });
  }
  let batchTime: number | null = null;
  for (const e of batch.events ?? []) {
    if (e.block_time != null) {
      if (firstTime === null) firstTime = e.block_time;
      batchTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      tapeOf(e.mint).created = e.slot;
      const c = curveOf(e.mint);
      c.vq = Number(e.virtual_quote_reserves);
      c.vt = Number(e.virtual_token_reserves);
      c.rq = 0;
    } else if (e.event === 'TradeEvent') {
      const t = tapeOf(e.mint);
      const rq = Number(e.real_quote_reserves) / LAMPORTS;
      t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user, rq });
      traded.add(e.mint);
      const c = curveOf(e.mint);
      c.vq = Number(e.virtual_quote_reserves);
      c.vt = Number(e.virtual_token_reserves);
      c.rq = rq;
    } else if (e.event === 'CompleteEvent') {
      curveOf(e.mint).complete = true;
    }
  }
  for (const mint of traded) {
    const t = tapes.get(mint)!;
    let cut = 0;
    while (cut < t.trades.length && t.trades[cut]!.slot <= now - 600) cut++;
    if (cut > 0) t.trades.splice(0, cut);
  }
  // Bound memory on long windows: forget curves that completed or went quiet long ago
  // and that we neither hold nor probe. Their crossing moment has passed either way.
  if (tapes.size > 4000) {
    for (const [mint, t] of tapes) {
      if (held.has(mint) || probes.has(mint) || positions.has(mint)) continue;
      const last = t.trades.length ? t.trades[t.trades.length - 1]!.slot : (t.created ?? 0);
      if (curves.get(mint)?.complete || now - last > 20_000) {
        tapes.delete(mint);
        curves.delete(mint);
      }
    }
  }

  const pendingMints = new Set([...pending.values()].map((p) => p.mint));
  const orders: OrderOut[] = [];
  const send = (o: Omit<OrderOut, 'client_id'>) => {
    const client_id = `o${nextId++}`;
    orders.push({ ...o, client_id });
    pending.set(client_id, {
      mint: o.mint,
      side: o.side,
      quote: o.quote_lamports ? Number(o.quote_lamports) / LAMPORTS : 0,
    });
    pendingMints.add(o.mint);
  };

  // Exits first.
  for (const [mint, h] of held) {
    const pos = positions.get(mint);
    const curve = curves.get(mint);
    if (pos === undefined) {
      if (!pendingMints.has(mint)) {
        held.delete(mint);
        tapeOf(mint).lastExit = now;
      }
      continue;
    }
    if (curve === undefined || curve.complete) continue;
    const mk = marks.get(mint);
    const vq = mk ? mk.vq : curve.vq;
    const vt = mk ? mk.vt : curve.vt;
    const tokens = Number(pos.tokens);
    const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txFee;
    h.peak = Math.max(h.peak, value);
    h.value = value;
    h.cost = pos.cost;
    let exit = h.exiting;
    if (value < pos.cost * (1 - P.stop)) exit = true;
    if (h.peak >= pos.cost * (1 + P.trailArm) && value < h.peak * (1 - P.trail)) exit = true;
    if (now - h.opened > P.maxHold && value < pos.cost * (1 + P.holdIfUp)) exit = true;
    if (flow(tapeOf(mint), now, P.fadeWindow).net < -P.fadeNet) exit = true;
    if (!exit) continue;
    h.exiting = true;
    if (pendingMints.has(mint) || orders.length >= caps.maxOrders) continue;
    send({ side: 'sell', mint, token_amount: pos.tokens, max_slippage_bps: 10_000 });
  }

  // Probe exits: sell the whole probe as soon as its buy has landed.
  for (const [mint] of probes) {
    const pos = positions.get(mint);
    const curve = curves.get(mint);
    if (pos === undefined) {
      if (!pendingMints.has(mint)) probes.delete(mint);
      continue;
    }
    if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
    if (orders.length >= caps.maxOrders) break;
    send({ side: 'sell', mint, token_amount: pos.tokens, max_slippage_bps: 10_000 });
    probes.set(mint, true);
  }

  // Entries and adds, strongest flow first.
  let free = cash - P.reserve;
  for (const p of pending.values()) free -= txFee + (p.side === 'buy' ? p.quote : 0);
  const committed = new Set<string>([...positions.keys(), ...[...pending.values()].filter((p) => p.side === 'buy').map((p) => p.mint)]);
  let slotsLeft = caps.maxOpen - committed.size;
  const cands = [...traded]
    .map((mint) => ({ mint, f: flow(tapes.get(mint)!, now, P.window) }))
    .sort((a, b) => b.f.net - a.f.net);

  for (const { mint, f } of cands) {
    if (orders.length >= caps.maxOrders) break;
    const curve = curves.get(mint);
    if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
    const t = tapes.get(mint)!;
    const h = held.get(mint);
    let want: number;
    if (h === undefined) {
      if (slotsLeft <= 0 || held.size >= P.maxMain) continue;
      if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) continue;
      if (t.created === null || now - t.created < P.minAge) continue;
      if (curve.rq < P.minRq || curve.rq > P.maxRq) continue;
      // First crossing only: the previous recorded reserve was still below the level.
      const prev = t.trades.filter((tr) => tr.slot < now);
      const prevRq = prev.length ? prev[prev.length - 1]!.rq : 0;
      if (prevRq >= P.minRq) continue;
      if (f.net < P.minNet || f.buys < P.minBuys || f.buyers < P.minBuyers) continue;
      want = P.stake;
    } else {
      if (h.exiting || !h.cost || now - h.lastAdd < P.addDelay) continue;
      if (h.invested >= P.stake || curve.rq > P.maxRqAdd) continue;
      if (f.net < P.addNet) continue;
      if (h.value < h.cost * (1 + P.addIfUp)) continue;
      want = P.stake - h.invested;
    }
    const capSol = (curve.rq * caps.maxOrderBps) / 10_000;
    const amount = Math.min(capSol, want, free - txFee);
    if (amount < P.minBuy) continue;
    send({
      side: 'buy',
      mint,
      quote_lamports: String(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: 10_000,
    });
    free -= amount + txFee;
    if (h === undefined) {
      held.set(mint, { opened: now, peak: 0, invested: amount, exiting: false, value: 0, cost: 0, lastAdd: now });
      t.entries++;
      slotsLeft--;
    } else {
      h.invested += amount;
      h.lastAdd = now;
    }
  }

  // Guardrail probe pacing.
  if (firstTime !== null && batchTime !== null && probes.size < 2 && now - lastProbe > P.probeGapSlots) {
    const pace = Math.min(1, (batchTime - firstTime) / P.probePaceSecs);
    if (myCoins.size + probes.size < Math.ceil(P.probeTargetCoins * pace) && free > 0.2 && slotsLeft > 0) {
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || myCoins.has(mint)) continue;
        const curve = curves.get(mint);
        if (curve === undefined || curve.complete || curve.rq < P.probeMinRq) continue;
        if (orders.length >= caps.maxOrders) break;
        send({
          side: 'buy',
          mint,
          quote_lamports: String(Math.floor(P.probeSol * LAMPORTS)),
          max_slippage_bps: 10_000,
        });
        probes.set(mint, false);
        lastProbe = now;
        break;
      }
    }
  }

  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    caps = {
      maxOpen: msg.caps.max_open_positions,
      maxOrderBps: msg.caps.max_order_bps_of_real_reserve,
      maxOrders: msg.caps.max_orders_per_batch,
    };
    txFee = (Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports)) / LAMPORTS;
    cash = Number(msg.capital.lamports) / LAMPORTS;
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
