// Pump.fun 6H paper-trading bot (agent-fun/replay/v2).
//
// Two-tier momentum strategy, designed from the dev window's statistics:
// holding a typical bonding curve decays fast, so the bot only commits real
// size where continuation actually showed up -- high-reserve curves with
// strong short-horizon momentum and buy-dominated flow from many wallets.
//   tier A: reserve >= 35 SOL, price up 25%+ over ~150 slots, net buy flow
//           >= 2 SOL with >= 78% buy share; size is built across batches
//           (the per-batch cap clips each buy) up to 2 SOL of cost, and
//           exits on a -10% stop, a trailing stop, a time stop, or a
//           decisive flow reversal.
//   tier B: small 0.06 SOL quick flips on decent momentum setups, taken
//           only until the distinct-mint guardrail is comfortably covered,
//           with a +18% take-profit and a tight stop/time exit.
// At most 5 open mints. Everything is a pure function of the batches
// received: no clock, no randomness, no environment, no network. The wire
// loop below speaks the replay protocol directly (hello / batch / done in,
// one reply per batch).

const SOL = 1_000_000_000n;

// ---- tunables -------------------------------------------------------------
const CFG = {
  maxPositions: 5,
  // Tier A: high-reserve curve, strong short momentum, buy-dominated flow.
  aTicketLamports: 450_000_000n, // per-batch buy (cap usually clips)
  aMaxCostLamports: 2_000_000_000n, // add on later batches up to this cost
  aReserveFloorSol: 35,
  aMinNetFlowSol: 2.0,
  aMinBuyShare: 0.78,
  aMinBuyers: 6,
  aMinMomentum: 0.25,
  aMaxMomentum: 1.5,
  aStopLoss: -0.1,
  aTrailArm: 0.2,
  aTrailDrop: 0.12,
  aTimeStopSlots: 4000,
  // Tier B: small quick flips, mainly to clear the distinct-mint guardrail.
  bTicketLamports: 60_000_000n,
  bReserveFloorSol: 8,
  bMinNetFlowSol: 0.8,
  bMinBuyShare: 0.7,
  bMinBuyers: 4,
  bMinMomentum: 0.15,
  bMaxMomentum: 0.8,
  bTakeProfit: 0.18,
  bStopLoss: -0.1,
  bTimeStopSlots: 800,
  bDistinctTarget: 28,
  reserveCeilSol: 400,
  minTradesSeen: 10,
  flowWindowSlots: 150,
  momentumBackSlots: 150,
  reversalNetSol: -2.0,
  cooldownSlots: 4000,
  buySlippageBps: 1000,
  sellSlippageBps: 2000,
  quietRelaxSlots: 8000,
};

// ---- per-mint bookkeeping -------------------------------------------------
interface FlowTick { slot: number; sol: number; buy: boolean; user: string }
interface PriceTick { slot: number; price: number }
interface Curve {
  mint: string;
  createdSlot: number | null;
  vToken: bigint; vQuote: bigint; rToken: bigint; rQuote: bigint;
  trades: number;
  complete: boolean;
  flow: FlowTick[];
  prices: PriceTick[];
}
interface Holding { tokens: bigint; cost: bigint; entrySlot: number; peak: number; tier: 'A' | 'B' }

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const pendingBuys = new Set<string>();
const pendingSells = new Set<string>();
const everBought = new Set<string>();
const lastExitSlot = new Map<string, number>();
const pendingTier = new Map<string, 'A' | 'B'>();
const roundTripped = new Set<string>();
let cash = 0n;
let txFee = 105_000n;
let buyCapBps = 100n;
let maxOrders = 16;
let lastEntrySlot = 0;
let orderSeq = 0;

function curveFor(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, vToken: 0n, vQuote: 0n, rToken: 0n, rQuote: 0n,
      trades: 0, complete: false, flow: [], prices: [],
    };
    curves.set(mint, c);
  }
  return c;
}

// Price in SOL per token, as a float ratio of the virtual reserves.
function markPrice(c: Curve): number {
  if (c.vToken === 0n) return 0;
  return Number(c.vQuote) / Number(c.vToken);
}

function notePrice(c: Curve, slot: number): void {
  const p = markPrice(c);
  if (p <= 0) return;
  const last = c.prices[c.prices.length - 1];
  if (!last || slot - last.slot >= 25) c.prices.push({ slot, price: p });
  else last.price = p;
  while (c.prices.length > 2 && slot - c.prices[0].slot > 4000) c.prices.shift();
}

// Price roughly `back` slots ago (oldest tick at or before that point).
function priceBack(c: Curve, slot: number, back: number): number {
  const target = slot - back;
  let found = 0;
  for (const t of c.prices) {
    if (t.slot <= target) found = t.price;
    else break;
  }
  return found;
}

interface FlowStats { net: number; buyShare: number; buyers: number; gross: number }
function flowStats(c: Curve, slot: number): FlowStats {
  const from = slot - CFG.flowWindowSlots;
  let buySol = 0, sellSol = 0;
  const buyers = new Set<string>();
  for (const t of c.flow) {
    if (t.slot < from) continue;
    if (t.buy) { buySol += t.sol; buyers.add(t.user); }
    else sellSol += t.sol;
  }
  const gross = buySol + sellSol;
  return {
    net: buySol - sellSol,
    buyShare: gross > 0 ? buySol / gross : 0,
    buyers: buyers.size,
    gross,
  };
}

// ---- order decisions ------------------------------------------------------
type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

function decide(slot: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];
  const relaxed = slot - lastEntrySlot > CFG.quietRelaxSlots && roundTripped.size + holdings.size < 25;

  // Exits first: free slots and cash before considering new entries.
  for (const [mint, h] of holdings) {
    if (pendingSells.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || h.tokens === 0n || h.cost === 0n) continue;
    const entryPrice = Number(h.cost) / Number(h.tokens);
    const now = markPrice(c);
    if (now <= 0 || entryPrice <= 0) continue;
    const ret = now / entryPrice - 1;
    if (ret > h.peak) h.peak = ret;
    const flow = flowStats(c, slot);
    const shouldExit = h.tier === 'A'
      ? ret <= CFG.aStopLoss ||
        (h.peak >= CFG.aTrailArm && ret <= h.peak - CFG.aTrailDrop) ||
        slot - h.entrySlot >= CFG.aTimeStopSlots ||
        (flow.net <= CFG.reversalNetSol && ret < 0.05)
      : ret >= CFG.bTakeProfit ||
        ret <= CFG.bStopLoss ||
        slot - h.entrySlot >= CFG.bTimeStopSlots ||
        (flow.net <= CFG.reversalNetSol && ret < 0.02);
    if (shouldExit) {
      orders.push({
        side: 'sell', client_id: `s${++orderSeq}`, mint,
        token_amount: h.tokens.toString(), max_slippage_bps: CFG.sellSlippageBps,
      });
      pendingSells.add(mint);
    }
  }

  // Score this batch's touched mints once; both tiers read the same stats.
  interface Scored { c: Curve; flow: FlowStats; momentum: number; reserveSol: number }
  const scored: Scored[] = [];
  for (const mint of touched) {
    if (pendingSells.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.trades < CFG.minTradesSeen) continue;
    const reserveSol = Number(c.rQuote) / 1e9;
    if (reserveSol > CFG.reserveCeilSol) continue;
    const past = priceBack(c, slot, CFG.momentumBackSlots);
    const momentum = past > 0 ? markPrice(c) / past - 1 : 0;
    scored.push({ c, flow: flowStats(c, slot), momentum, reserveSol });
  }
  const isA = (x: Scored): boolean =>
    x.reserveSol >= CFG.aReserveFloorSol &&
    x.flow.net >= CFG.aMinNetFlowSol &&
    x.flow.buyShare >= CFG.aMinBuyShare &&
    x.flow.buyers >= CFG.aMinBuyers &&
    x.momentum >= CFG.aMinMomentum && x.momentum <= CFG.aMaxMomentum;
  const isB = (x: Scored): boolean =>
    x.reserveSol >= CFG.bReserveFloorSol &&
    x.flow.net >= (relaxed ? CFG.bMinNetFlowSol * 0.4 : CFG.bMinNetFlowSol) &&
    x.flow.buyShare >= (relaxed ? 0.6 : CFG.bMinBuyShare) &&
    x.flow.buyers >= CFG.bMinBuyers &&
    (relaxed || (x.momentum >= CFG.bMinMomentum && x.momentum <= CFG.bMaxMomentum));

  let freeCash = cash - BigInt(pendingBuys.size + pendingSells.size) * txFee;
  const tryBuy = (x: Scored, ticket: bigint, tier: 'A' | 'B'): boolean => {
    if (orders.length >= maxOrders) return false;
    const cap = (x.c.rQuote * buyCapBps) / 10_000n;
    let size = ticket;
    if (size > (cap * 95n) / 100n) size = (cap * 95n) / 100n;
    const affordable = freeCash - txFee * 2n;
    if (size > affordable) size = affordable;
    if (size < 15_000_000n) return false;
    orders.push({
      side: 'buy', client_id: `b${++orderSeq}`, mint: x.c.mint,
      quote_lamports: size.toString(), max_slippage_bps: CFG.buySlippageBps,
    });
    pendingBuys.add(x.c.mint);
    pendingTier.set(x.c.mint, tier);
    everBought.add(x.c.mint);
    freeCash -= size + txFee;
    lastEntrySlot = slot;
    return true;
  };

  // Add to tier-A holdings while the signal persists (the per-batch cap
  // clips each buy, so size is built across batches).
  for (const x of scored) {
    const h = holdings.get(x.c.mint);
    if (!h || h.tier !== 'A' || pendingBuys.has(x.c.mint)) continue;
    if (h.cost >= CFG.aMaxCostLamports) continue;
    if (isA(x)) tryBuy(x, CFG.aTicketLamports, 'A');
  }

  const openCount = new Set([...holdings.keys(), ...pendingBuys]).size;
  let slotsFree = Math.min(CFG.maxPositions, 5) - openCount + pendingSells.size;
  if (slotsFree <= 0) return orders.slice(0, maxOrders);

  const fresh = (x: Scored): boolean =>
    !holdings.has(x.c.mint) && !pendingBuys.has(x.c.mint) &&
    slot - (lastExitSlot.get(x.c.mint) ?? -1e9) >= CFG.cooldownSlots;

  // Tier A entries first, strongest net flow first.
  for (const x of scored.filter((x) => fresh(x) && isA(x)).sort((a, b) => b.flow.net - a.flow.net)) {
    if (slotsFree <= 0) break;
    if (tryBuy(x, CFG.aTicketLamports, 'A')) slotsFree--;
  }
  // Tier B only until the distinct-mint guardrail is comfortably covered.
  if (roundTripped.size + holdings.size < CFG.bDistinctTarget) {
    const bCandidates = scored.filter((x) => fresh(x) && isB(x)).sort((a, b) => {
      const freshA = everBought.has(a.c.mint) ? 1 : 0;
      const freshB = everBought.has(b.c.mint) ? 1 : 0;
      return freshA !== freshB ? freshA - freshB : b.flow.net - a.flow.net;
    });
    for (const x of bCandidates) {
      if (slotsFree <= 0) break;
      if (tryBuy(x, CFG.bTicketLamports, 'B')) slotsFree--;
    }
  }
  return orders.slice(0, maxOrders);
}

// ---- batch intake ---------------------------------------------------------
function applyBatch(batch: any): Set<string> {
  cash = BigInt(batch.account.cash_lamports);
  const seen = new Set<string>();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens === 0n) continue;
    seen.add(p.mint);
    const prev = holdings.get(p.mint);
    holdings.set(p.mint, {
      tokens,
      cost: BigInt(p.cost_lamports),
      entrySlot: prev ? prev.entrySlot : batch.slot,
      peak: prev ? prev.peak : 0,
      tier: prev ? prev.tier : (pendingTier.get(p.mint) ?? 'B'),
    });
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint)) holdings.delete(mint);
  }
  for (const f of batch.fills) {
    if (f.side === 'buy') pendingBuys.delete(f.mint);
    else {
      pendingSells.delete(f.mint);
      if (f.status === 'filled') { roundTripped.add(f.mint); lastExitSlot.set(f.mint, batch.slot); }
    }
  }
  for (const m of batch.marks) {
    const c = curveFor(m.mint);
    c.vToken = BigInt(m.virtual_token_reserves);
    c.vQuote = BigInt(m.virtual_quote_reserves);
    c.rToken = BigInt(m.real_token_reserves);
    c.rQuote = BigInt(m.real_quote_reserves);
    notePrice(c, m.slot);
  }
  const touched = new Set<string>();
  for (const e of batch.events) {
    const c = curveFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.vToken = BigInt(e.virtual_token_reserves);
      c.vQuote = BigInt(e.virtual_quote_reserves);
      c.rToken = BigInt(e.real_token_reserves);
      c.rQuote = 0n;
      notePrice(c, e.slot);
    } else if (e.event === 'TradeEvent') {
      c.vToken = BigInt(e.virtual_token_reserves);
      c.vQuote = BigInt(e.virtual_quote_reserves);
      c.rToken = BigInt(e.real_token_reserves);
      c.rQuote = BigInt(e.real_quote_reserves);
      c.trades++;
      c.flow.push({
        slot: e.slot,
        sol: Number(BigInt(e.quote_amount)) / 1e9,
        buy: Boolean(e.is_buy),
        user: String(e.user),
      });
      while (c.flow.length > 0 && e.slot - c.flow[0].slot > CFG.flowWindowSlots * 3) c.flow.shift();
      notePrice(c, e.slot);
      touched.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  return touched;
}

// ---- wire loop ------------------------------------------------------------
async function main(): Promise<void> {
  let buf = '';
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    buf += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        cash = BigInt(msg.capital.lamports);
        txFee = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
        buyCapBps = BigInt(msg.caps.max_order_bps_of_real_reserve);
        maxOrders = msg.caps.max_orders_per_batch;
      } else if (msg.type === 'batch') {
        const touched = applyBatch(msg);
        const orders = decide(msg.slot, touched);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
