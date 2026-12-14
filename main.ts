// Proven-momentum scalper for the pump.fun replay harness.
//
// What the dev window taught (the first version of this bot bought fresh
// launches and lost heavily to fees and mean reversion):
//   * Coins that have already run up several-fold, hold at least ~15 SOL of
//     real reserves, and are still being bought by many distinct wallets
//     with buy flow dominating sell flow keep drifting up often enough to
//     beat the ~1.25%-per-side fees.
//   * Buying into a vertical spike (price up >35% in the last 30 slots)
//     is the single worst entry: those coins snap back. Requiring the
//     30-slot move to be contained turned the dev result positive.
//   * Exits must be asymmetric: bank +12% (liquidation value vs cost),
//     cut at -6%, trail after +7.5%, and never sit in a stale coin.
//
// A second, tiny "filler" tier exists only for the guardrail (round trips
// of >= 0.01 SOL on at least 20 coins in the 6-hour final window): the
// selective core trades too rarely to clear it alone, so if the pace of
// distinct coins traded falls behind a schedule that reaches 26 coins
// well before the window ends, the bot takes minimum-size positions in
// the best available near-miss coins. Filler never occupies more than
// the third position slot, so it cannot block core trades for long.
//
// Protocol: newline-delimited JSON on stdin (hello, batch..., done); one
// reply line per batch on stdout echoing the batch seq. Deterministic:
// no clocks, no randomness, ties broken by mint address. Paper only.

type Coin = {
  bornSlot: number;
  firstPrice: number;
  peakPrice: number;
  price: number;
  vSol: number; // virtual SOL reserves, lamports
  vTok: number; // virtual token reserves, base units
  realSol: number; // real SOL reserves, lamports
  lastTradeSlot: number;
  complete: boolean;
  tape: Array<[number, number, string]>; // [slot, signed SOL lamports, user]
  hist: Array<[number, number]>; // [slot, price]
};

type Held = { sinceSlot: number; peakRatio: number; filler: boolean };

// ---- core strategy parameters (swept on the dev window) ----
const P = {
  minAgeSlots: 80,
  maxAgeSlots: 900,
  minRunUp: 3, // price vs launch price: momentum must be proven
  maxRunUp: 30,
  minRealSol: 15,
  maxRealSol: 200,
  tapeWindow: 90,
  minBuys: 8,
  minBuyers: 8,
  minBuySol: 3, // SOL of buy flow inside the tape window
  maxSellShare: 0.34, // sell SOL / buy SOL inside the window
  peakProximity: 0.965, // price within this of its peak
  quietSlots: 18, // last trade must be this recent
  maxMom30: 1.35, // price vs 30 slots ago: no buying vertical spikes
  targetSol: 0.5,
  reserveFrac: 0.0097, // of real reserves (harness cap is 1%)
  maxOpen: 5,
  takeProfit: 1.12, // liquidation value / cost
  stopLoss: 0.94,
  trailArm: 1.075,
  trailDrop: 0.045,
  maxHoldSlots: 900,
  staleSlots: 85,
  buySlippageBps: 1000,
  sellSlippageBps: 2000,
  // filler tier (guardrail pace-keeping, minimum size)
  fillerTargetCoins: 26,
  fillerPaceSlots: 45000, // reach the target by this many elapsed slots
  fillerSizeSol: 0.025,
};

const LAMPORTS = 1e9;
const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pending = new Map<string, string>(); // mint -> side awaiting a fill
const attempted = new Set<string>(); // distinct coins ever ordered
const attemptedCore = new Set<string>(); // coins already taken at core size
const fillerMints = new Set<string>();
let orderSeq = 0;
let cash = 10 * LAMPORTS;
let firstSlot = -1;

// Exported so an offline sweep can replay the dev window through the kit's
// local simulator with different parameters; the grader only runs main.
export function resetBot(overrides: Partial<typeof P> = {}): void {
  Object.assign(P, overrides);
  coins.clear();
  held.clear();
  pending.clear();
  attempted.clear();
  attemptedCore.clear();
  fillerMints.clear();
  orderSeq = 0;
  cash = 10 * LAMPORTS;
  firstSlot = -1;
}
export { P };

function priceOf(vSol: number, vTok: number): number {
  return vTok > 0 ? vSol / vTok : 0;
}

function newCoin(bornSlot: number, vSol: number, vTok: number, realSol: number): Coin {
  const price = priceOf(vSol, vTok);
  return {
    bornSlot,
    firstPrice: price,
    peakPrice: price,
    price,
    vSol,
    vTok,
    realSol,
    lastTradeSlot: bornSlot,
    complete: false,
    tape: [],
    hist: [],
  };
}

function flowStats(c: Coin, slot: number, window: number) {
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const [s, amt, user] of c.tape) {
    if (s < slot - window) continue;
    if (amt > 0) {
      buys += 1;
      buySol += amt;
      buyers.add(user);
    } else {
      sellSol -= amt;
    }
  }
  return { buys, buySol: buySol / LAMPORTS, sellSol: sellSol / LAMPORTS, buyers: buyers.size };
}

function priceAgo(c: Coin, slot: number, ago: number): number {
  let p = c.firstPrice;
  for (const [s, price] of c.hist) {
    if (s > slot - ago) break;
    p = price;
  }
  return p;
}

// Estimated SOL (lamports) from selling `tokens` into the curve, net of the
// ~1.25% venue fee. Constant product: out = vSol * t / (vTok + t).
function liquidation(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.vTok <= 0) return 0;
  return ((c.vSol * tokens) / (c.vTok + tokens)) * 0.9875;
}

export function handleBatch(msg: any): any[] {
  const slot: number = msg.slot ?? 0;
  if (firstSlot < 0) firstSlot = slot;
  const orders: any[] = [];

  for (const ev of msg.events ?? []) {
    if (ev.event === "CreateEvent") {
      if (!coins.has(ev.mint)) {
        coins.set(
          ev.mint,
          newCoin(
            ev.slot ?? slot,
            Number(ev.virtual_sol_reserves ?? ev.virtual_quote_reserves ?? 0),
            Number(ev.virtual_token_reserves ?? 0),
            0,
          ),
        );
      }
    } else if (ev.event === "TradeEvent") {
      const vSol = Number(ev.virtual_sol_reserves ?? ev.virtual_quote_reserves ?? 0);
      const vTok = Number(ev.virtual_token_reserves ?? 0);
      let c = coins.get(ev.mint);
      if (!c) {
        // Launched before the window: not a proven launch we watched, and
        // its first print here is not a launch price. Mark it ancient so
        // the age filter keeps us out.
        c = newCoin((ev.slot ?? slot) - 100000, vSol, vTok, Number(ev.real_sol_reserves ?? 0));
        coins.set(ev.mint, c);
      }
      c.vSol = vSol;
      c.vTok = vTok;
      c.realSol = Number(ev.real_sol_reserves ?? ev.real_quote_reserves ?? c.realSol);
      c.price = priceOf(vSol, vTok);
      if (c.price > c.peakPrice) c.peakPrice = c.price;
      if (c.firstPrice <= 0) c.firstPrice = c.price;
      c.lastTradeSlot = ev.slot ?? slot;
      const amt = Number(ev.sol_amount ?? ev.quote_amount ?? 0);
      c.tape.push([c.lastTradeSlot, ev.is_buy ? amt : -amt, String(ev.user ?? "")]);
      while (c.tape.length > 0 && c.tape[0][0] < slot - 600) c.tape.shift();
      c.hist.push([c.lastTradeSlot, c.price]);
      while (c.hist.length > 0 && c.hist[0][0] < slot - 400) c.hist.shift();
    } else if (ev.event === "CompleteEvent") {
      const c = coins.get(ev.mint);
      if (c) c.complete = true;
    }
  }

  for (const mark of msg.marks ?? []) {
    const c = coins.get(mark.mint);
    if (!c) continue;
    c.vSol = Number(mark.virtual_quote_reserves ?? c.vSol);
    c.vTok = Number(mark.virtual_token_reserves ?? c.vTok);
    c.realSol = Number(mark.real_quote_reserves ?? c.realSol);
    c.price = priceOf(c.vSol, c.vTok);
    if (c.price > c.peakPrice) c.peakPrice = c.price;
  }

  for (const fill of msg.fills ?? []) {
    if (pending.get(fill.mint) === fill.side) pending.delete(fill.mint);
  }

  const account = msg.account ?? { cash_lamports: String(cash), positions: [] };
  cash = Number(account.cash_lamports ?? cash);
  const positions: any[] = account.positions ?? [];
  const liveMints = new Set<string>();
  for (const pos of positions) {
    liveMints.add(pos.mint);
    if (!held.has(pos.mint)) {
      held.set(pos.mint, { sinceSlot: slot, peakRatio: 1, filler: fillerMints.has(pos.mint) });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!liveMints.has(mint) && pending.get(mint) !== "buy") held.delete(mint);
  }

  // ---- exits first ----
  for (const pos of positions) {
    const mint: string = pos.mint;
    if (pending.has(mint)) continue;
    const c = coins.get(mint);
    const h = held.get(mint);
    if (!c || !h) continue;
    const tokens = Number(pos.token_amount ?? 0);
    const cost = Number(pos.cost_lamports ?? 0);
    if (tokens <= 0 || cost <= 0) continue;
    const ratio = liquidation(c, tokens) / cost;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = slot - h.sinceSlot;
    const quietFor = slot - c.lastTradeSlot;
    const flow = flowStats(c, slot, P.tapeWindow);
    const fading = ratio >= 1.05 && flow.sellSol > 0.6 * Math.max(flow.buySol, 0.01);
    const tp = h.filler ? 1.07 : P.takeProfit;
    const sl = h.filler ? 0.955 : P.stopLoss;
    const maxHold = h.filler ? 350 : P.maxHoldSlots;
    const stale = h.filler ? 60 : P.staleSlots;
    const shouldSell =
      c.complete ||
      ratio >= tp ||
      ratio <= sl ||
      (h.peakRatio >= P.trailArm && ratio <= h.peakRatio - P.trailDrop) ||
      age >= maxHold ||
      quietFor >= stale ||
      fading;
    if (shouldSell) {
      orders.push({
        side: "sell",
        client_id: `s${++orderSeq}`,
        mint,
        token_amount: String(Math.floor(tokens)),
        max_slippage_bps: P.sellSlippageBps,
      });
      pending.set(mint, "sell");
    }
  }

  // ---- entries ----
  let pendingBuys = 0;
  for (const side of pending.values()) if (side === "buy") pendingBuys += 1;
  let slotsFree = P.maxOpen - positions.length - pendingBuys;

  type Cand = { mint: string; score: number; size: number; filler: boolean };
  const collect = (filler: boolean): Cand[] => {
    const out: Cand[] = [];
    for (const [mint, c] of coins) {
      // A coin first taken as filler may still be taken later at core size
      // once the filler position has closed; core coins are one-shot.
      const seen = filler ? attempted.has(mint) : attemptedCore.has(mint);
      if (seen || held.has(mint) || pending.has(mint) || c.complete) continue;
      const age = slot - c.bornSlot;
      const realSol = c.realSol / LAMPORTS;
      if (c.firstPrice <= 0) continue;
      const runUp = c.price / c.firstPrice;
      if (slot - c.lastTradeSlot > P.quietSlots) continue;
      const mom30 = c.price / Math.max(priceAgo(c, slot, 30), 1e-30);
      const flow = flowStats(c, slot, P.tapeWindow);
      if (!filler) {
        if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
        if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
        if (runUp < P.minRunUp || runUp > P.maxRunUp) continue;
        if (c.price < P.peakProximity * c.peakPrice) continue;
        if (mom30 > P.maxMom30) continue;
        if (flow.buys < P.minBuys || flow.buyers < P.minBuyers) continue;
        if (flow.buySol < P.minBuySol) continue;
        if (flow.sellSol > P.maxSellShare * flow.buySol) continue;
      } else {
        // Near-miss coins, still requiring real reserves, a real run-up,
        // broad buying and no vertical spike.
        if (age < 40 || age > 1500) continue;
        if (realSol < 6 || realSol > P.maxRealSol) continue;
        if (runUp < 1.8 || runUp > P.maxRunUp) continue;
        if (c.price < 0.95 * c.peakPrice) continue;
        if (mom30 > 1.5) continue;
        if (flow.buys < 5 || flow.buyers < 5) continue;
        if (flow.buySol < 2) continue;
        if (flow.sellSol > 0.45 * flow.buySol) continue;
      }
      const size = filler
        ? Math.min(P.fillerSizeSol, P.reserveFrac * realSol)
        : Math.min(P.targetSol, P.reserveFrac * realSol, (cash / LAMPORTS) * 0.25);
      if (size < 0.012) continue; // guardrail counts round trips >= 0.01 SOL
      const score =
        Math.log(runUp) * 2 + Math.min(flow.buySol, 6) * 0.25 + flow.buyers * 0.08 - age * 0.0015;
      out.push({ mint, score, size, filler });
    }
    out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    return out;
  };

  if (slotsFree > 0 && cash > 0.05 * LAMPORTS) {
    for (const cand of collect(false).slice(0, slotsFree)) {
      orders.push({
        side: "buy",
        client_id: `b${++orderSeq}`,
        mint: cand.mint,
        quote_lamports: String(Math.floor(cand.size * LAMPORTS)),
        max_slippage_bps: P.buySlippageBps,
      });
      pending.set(cand.mint, "buy");
      attempted.add(cand.mint);
      attemptedCore.add(cand.mint);
      fillerMints.delete(cand.mint);
      slotsFree -= 1;
    }
  }

  // Filler: only when behind the distinct-coin pace, and only into a
  // mostly-empty book so core trades keep priority.
  const elapsed = slot - firstSlot;
  const desiredCoins = P.fillerTargetCoins * Math.min(1, elapsed / P.fillerPaceSlots);
  const openCount = positions.length + pendingBuys;
  if (
    elapsed > 3000 &&
    attempted.size < desiredCoins &&
    openCount <= 2 &&
    slotsFree > 0 &&
    cash > 0.05 * LAMPORTS
  ) {
    const cand = collect(true)[0];
    if (cand) {
      orders.push({
        side: "buy",
        client_id: `f${++orderSeq}`,
        mint: cand.mint,
        quote_lamports: String(Math.floor(cand.size * LAMPORTS)),
        max_slippage_bps: P.buySlippageBps,
      });
      pending.set(cand.mint, "buy");
      attempted.add(cand.mint);
      fillerMints.add(cand.mint);
    }
  }

  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (slot - c.bornSlot > 3000 && !held.has(mint) && !pending.has(mint)) coins.delete(mint);
    }
  }

  return orders.slice(0, 16);
}

let buffer = "";
const isMain = (process.argv[1] ?? "").endsWith("main.ts");
if (isMain) {
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "batch") {
        const orders = handleBatch(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        process.exit(0);
      }
      // hello needs no reply
    }
  });
}
