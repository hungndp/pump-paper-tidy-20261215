// Pump.fun 6H paper-trading bot (agent-fun/replay/v2, self-contained).
//
// Wire protocol: read JSON lines on stdin -- one "hello", then "batch"
// messages (each carrying this slot's events, marks, fills and account),
// answer every batch with exactly one {"type":"reply","seq":...,"orders":[...]}
// line on stdout, stop on "done". Deterministic: no clock, no environment,
// no randomness; every decision is a function of the batches seen so far.
//
// Strategy, three tiers sharing one set of coin state:
//   core   -- proven-runner pullback scalp: a coin that already ran >=2.5x
//             its create price, pulled back 12-35% from a fresh peak, still
//             >=1.8x create, with buy flow in control and a creator who has
//             not sold. Half out at +10%, the rest rides to a -7% stop, a
//             450-slot cap, a stall exit, or a creator dump.
//   scout  -- smaller stake on the same shape at looser thresholds
//             (>=1.8x run, >=1.4x now, 12-40% dip), +5%/-6%, 90-slot cap.
//   pacer  -- guardrail insurance: tiny quick flips paced so committed
//             round trips reach ~30 inside a 6h final window (the floor is
//             a >=0.01 SOL round trip on >=20 coins), +3%/-3%, 25-slot cap.
// One buy per coin ever (a refused buy is forgotten and may be retried on
// another coin), at most 2 new positions per batch, at most 5 open, every
// buy capped at 1% of the coin's real SOL reserve, and core/scout stop
// opening once marked equity falls under 9.5 of the 10 SOL stake.

const SOL = 1_000_000_000;
const MAX_OPEN = 5;
const MAX_ORDERS_PER_BATCH = 16;
const MAX_NEW_PER_BATCH = 2;
const RESERVE_CAP_BPS = 100; // 1% of real reserve per buy
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 2500;
const EQUITY_FLOOR_SOL = 9.5;
const FLOW_TRADES = 12;
const PEAK_LOOKBACK_SLOTS = 240;
const PEAK_MAX_AGE_SLOTS = 40;

const CORE = {
  stakeSol: 0.5, minAge: 40, maxAge: 1800, minRealSol: 18, maxRealSol: 120,
  minPeakMult: 2.5, minNowMult: 1.8, minDip: 0.12, maxDip: 0.35,
  minBuys: 7, minNetSol: 0.3, maxSellSol: 2,
  takeProfit: 1.10, stop: 0.93, maxHoldSlots: 700,
  stallSlots: 120, stallBelow: 1.02,
};
const SCOUT = {
  stakeSol: 0.03, minAge: 40, maxAge: 1800, minRealSol: 12,
  minPeakMult: 1.8, minNowMult: 1.4, minDip: 0.12, maxDip: 0.40,
  minBuys: 7, minNetSol: 0.2, maxSellSol: 2,
  takeProfit: 1.05, stop: 0.94, maxHoldSlots: 90,
};
const PACER = {
  stakeSol: 0.011, minAge: 100, minRealSol: 4, minNowMult: 1.5,
  minBuys: 7, minNetSol: 0.2, maxSellSol: 2,
  takeProfit: 1.03, stop: 0.97, maxHoldSlots: 25,
  startAfterSlots: 4000, intervalSlots: 1500, targetCap: 30,
};

type Tier = 'core' | 'scout' | 'pacer';

interface RecentTrade { buy: boolean; sol: number }
interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  createPrice: number | null;
  price: number;
  virtualQuote: number;
  virtualToken: number;
  realQuoteSol: number;
  complete: boolean;
  creatorSold: boolean;
  history: { slot: number; price: number }[];
  recent: RecentTrade[];
}
interface HeldMeta { tier: Tier; entrySlot: number; tookProfit: boolean }
interface Pending { mint: string; side: 'buy' | 'sell'; tier: Tier; slot: number }

const coins = new Map<string, Coin>();
const held = new Map<string, HeldMeta>();
const pending = new Map<string, Pending>();
const everBought = new Set<string>();
let committedTrips = 0;
let firstSlot: number | null = null;
let orderSeq = 0;
let cashLamports = 10 * SOL;
let positions = new Map<string, { tokens: bigint; cost: bigint }>();

function priceOf(virtualQuote: string, virtualToken: string): number {
  const vt = Number(virtualToken);
  return vt > 0 ? Number(virtualQuote) / vt : 0;
}

function getCoin(mint: string): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint, createdSlot: null, creator: null, createPrice: null, price: 0,
      virtualQuote: 0, virtualToken: 0, realQuoteSol: 0, complete: false,
      creatorSold: false, history: [], recent: [],
    };
    coins.set(mint, coin);
  }
  return coin;
}

function applyReserves(coin: Coin, slot: number, vq: string, vt: string, rq: string): void {
  coin.virtualQuote = Number(vq);
  coin.virtualToken = Number(vt);
  coin.realQuoteSol = Number(rq) / SOL;
  coin.price = priceOf(vq, vt);
  if (coin.price > 0) {
    coin.history.push({ slot, price: coin.price });
    while (coin.history.length > 0 && slot - coin.history[0].slot > PEAK_LOOKBACK_SLOTS + 60) {
      coin.history.shift();
    }
  }
}

// Spot mark of `tokens` at the curve price, net of curve fees (~1.25%).
// Marking at spot (not at constant-product sell proceeds) keeps the exit
// ratios comparable to the entry cost: our own size is capped at 1% of the
// real reserve, so the price impact we would pay on exit is second-order
// next to the move we are trying to ride.
function sellProceedsSol(coin: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || coin.price <= 0) return 0;
  return t * coin.price / SOL * 0.9875;
}

function recentPeak(coin: Coin, slot: number): { price: number; slot: number } {
  let best = { price: 0, slot: -1 };
  for (const h of coin.history) {
    if (slot - h.slot <= PEAK_LOOKBACK_SLOTS && h.price > best.price) best = h;
  }
  return best;
}

function flow(coin: Coin): { buys: number; netSol: number; maxSellSol: number; count: number } {
  let buys = 0, netSol = 0, maxSellSol = 0;
  for (const t of coin.recent) {
    if (t.buy) { buys++; netSol += t.sol; }
    else { netSol -= t.sol; if (t.sol > maxSellSol) maxSellSol = t.sol; }
  }
  return { buys, netSol, maxSellSol, count: coin.recent.length };
}

function flowInControl(coin: Coin, minBuys: number, minNetSol: number, maxSellSol: number): boolean {
  const f = flow(coin);
  return f.count >= 8 && f.buys >= minBuys && f.netSol >= minNetSol && f.maxSellSol < maxSellSol;
}

function dipFromPeak(coin: Coin, slot: number): { peakMult: number; nowMult: number; dip: number; peakAge: number } | null {
  if (coin.createPrice === null || coin.createPrice <= 0 || coin.price <= 0) return null;
  const peak = recentPeak(coin, slot);
  if (peak.price <= 0) return null;
  return {
    peakMult: peak.price / coin.createPrice,
    nowMult: coin.price / coin.createPrice,
    dip: (peak.price - coin.price) / peak.price,
    peakAge: slot - peak.slot,
  };
}

function tradable(coin: Coin, slot: number, minAge: number, maxAge: number): boolean {
  if (coin.complete || coin.creatorSold || coin.createdSlot === null) return false;
  const age = slot - coin.createdSlot;
  return age >= minAge && age <= maxAge;
}

function cappedStakeLamports(coin: Coin, stakeSol: number): bigint {
  const cap = Math.floor(coin.realQuoteSol * SOL * RESERVE_CAP_BPS / 10_000);
  return BigInt(Math.min(Math.floor(stakeSol * SOL), cap));
}

function pacerTarget(elapsedSlots: number): number {
  if (elapsedSlots <= PACER.startAfterSlots) return 0;
  const paced = 1 + Math.floor((elapsedSlots - PACER.startAfterSlots) / PACER.intervalSlots);
  return Math.min(PACER.targetCap, paced);
}

function hasPending(mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

function openPacerCount(): number {
  let n = 0;
  for (const meta of held.values()) if (meta.tier === 'pacer') n++;
  for (const p of pending.values()) if (p.side === 'buy' && p.tier === 'pacer') n++;
  return n;
}

function committedPositionCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function markedEquitySol(): number {
  let equity = cashLamports / SOL;
  for (const [mint, pos] of positions) {
    const coin = coins.get(mint);
    if (coin) equity += sellProceedsSol(coin, pos.tokens);
  }
  return equity;
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function placeBuy(orders: OrderOut[], coin: Coin, tier: Tier, stakeSol: number, slot: number): boolean {
  const amount = cappedStakeLamports(coin, stakeSol);
  if (amount < BigInt(Math.floor(0.0105 * SOL))) return false;
  if (Number(amount) > cashLamports) return false;
  const clientId = `b${++orderSeq}`;
  orders.push({
    side: 'buy', client_id: clientId, mint: coin.mint,
    quote_lamports: amount.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
  pending.set(clientId, { mint: coin.mint, side: 'buy', tier, slot });
  everBought.add(coin.mint);
  committedTrips++;
  cashLamports -= Number(amount);
  return true;
}

function placeSell(orders: OrderOut[], mint: string, tier: Tier, tokens: bigint, slot: number): void {
  if (tokens <= 0n) return;
  const clientId = `s${++orderSeq}`;
  orders.push({
    side: 'sell', client_id: clientId, mint,
    token_amount: tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
  });
  pending.set(clientId, { mint, side: 'sell', tier, slot });
}

function exitOrders(orders: OrderOut[], slot: number): void {
  for (const [mint, pos] of positions) {
    const meta = held.get(mint);
    const coin = coins.get(mint);
    if (!meta || !coin || pos.tokens <= 0n || pos.cost <= 0n) continue;
    if (hasPending(mint, 'sell')) continue;
    const ratio = sellProceedsSol(coin, pos.tokens) / (Number(pos.cost) / SOL);
    const age = slot - meta.entrySlot;
    if (meta.tier === 'core') {
      if (!meta.tookProfit && ratio >= CORE.takeProfit) {
        meta.tookProfit = true;
        placeSell(orders, mint, 'core', pos.tokens / 2n, slot);
      } else if (
        coin.creatorSold || ratio <= CORE.stop || age >= CORE.maxHoldSlots ||
        (!meta.tookProfit && age >= CORE.stallSlots && ratio < CORE.stallBelow)
      ) {
        placeSell(orders, mint, 'core', pos.tokens, slot);
      }
    } else if (meta.tier === 'scout') {
      if (coin.creatorSold || ratio >= SCOUT.takeProfit || ratio <= SCOUT.stop || age >= SCOUT.maxHoldSlots) {
        placeSell(orders, mint, 'scout', pos.tokens, slot);
      }
    } else {
      if (coin.creatorSold || ratio >= PACER.takeProfit || ratio <= PACER.stop || age >= PACER.maxHoldSlots) {
        placeSell(orders, mint, 'pacer', pos.tokens, slot);
      }
    }
    if (orders.length >= MAX_ORDERS_PER_BATCH) return;
  }
}

function entryOrders(orders: OrderOut[], slot: number, candidates: string[]): void {
  const equityOk = markedEquitySol() >= EQUITY_FLOOR_SOL;
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  let opened = 0;
  for (const mint of candidates) {
    if (opened >= MAX_NEW_PER_BATCH || orders.length >= MAX_ORDERS_PER_BATCH) return;
    if (committedPositionCount() >= MAX_OPEN) return;
    if (everBought.has(mint) || positions.has(mint) || hasPending(mint, 'buy')) continue;
    const coin = coins.get(mint);
    if (!coin) continue;
    const shape = dipFromPeak(coin, slot);
    if (!shape) continue;

    if (
      equityOk && tradable(coin, slot, CORE.minAge, CORE.maxAge) &&
      coin.realQuoteSol >= CORE.minRealSol && coin.realQuoteSol <= CORE.maxRealSol &&
      shape.peakMult >= CORE.minPeakMult && shape.nowMult >= CORE.minNowMult &&
      shape.dip >= CORE.minDip && shape.dip <= CORE.maxDip &&
      shape.peakAge <= PEAK_MAX_AGE_SLOTS &&
      flowInControl(coin, CORE.minBuys, CORE.minNetSol, CORE.maxSellSol)
    ) {
      if (placeBuy(orders, coin, 'core', CORE.stakeSol, slot)) opened++;
      continue;
    }
    if (
      equityOk && tradable(coin, slot, SCOUT.minAge, SCOUT.maxAge) &&
      coin.realQuoteSol >= SCOUT.minRealSol &&
      shape.peakMult >= SCOUT.minPeakMult && shape.nowMult >= SCOUT.minNowMult &&
      shape.dip >= SCOUT.minDip && shape.dip <= SCOUT.maxDip &&
      shape.peakAge <= PEAK_MAX_AGE_SLOTS &&
      flowInControl(coin, SCOUT.minBuys, SCOUT.minNetSol, SCOUT.maxSellSol)
    ) {
      if (placeBuy(orders, coin, 'scout', SCOUT.stakeSol, slot)) opened++;
      continue;
    }
    if (
      committedTrips < pacerTarget(elapsed) && openPacerCount() < 1 &&
      tradable(coin, slot, PACER.minAge, Number.MAX_SAFE_INTEGER) &&
      coin.realQuoteSol >= PACER.minRealSol && shape.nowMult >= PACER.minNowMult &&
      flowInControl(coin, PACER.minBuys, PACER.minNetSol, PACER.maxSellSol)
    ) {
      if (placeBuy(orders, coin, 'pacer', PACER.stakeSol, slot)) opened++;
    }
  }
}

function applyBatch(batch: any): OrderOut[] {
  const slot: number = batch.slot;
  if (firstSlot === null) firstSlot = slot;

  for (const fill of batch.fills ?? []) {
    const p = pending.get(fill.client_id);
    pending.delete(fill.client_id);
    if (!p) continue;
    if (p.side === 'buy') {
      if (fill.status === 'filled') {
        held.set(p.mint, { tier: p.tier, entrySlot: slot, tookProfit: false });
      } else {
        // Refused buy: forget it so the coin (and the trip count) frees up.
        everBought.delete(p.mint);
        committedTrips = Math.max(0, committedTrips - 1);
      }
    }
  }

  cashLamports = Number(batch.account.cash_lamports);
  positions = new Map();
  for (const pos of batch.account.positions ?? []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens > 0n) positions.set(pos.mint, { tokens, cost: BigInt(pos.cost_lamports) });
  }
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !hasPending(mint, 'buy')) held.delete(mint);
  }

  for (const mark of batch.marks ?? []) {
    applyReserves(getCoin(mark.mint), mark.slot,
      mark.virtual_quote_reserves, mark.virtual_token_reserves, mark.real_quote_reserves);
  }

  const candidates: string[] = [];
  const seenCandidate = new Set<string>();
  for (const event of batch.events ?? []) {
    const coin = getCoin(event.mint);
    if (event.event === 'CreateEvent') {
      coin.createdSlot = event.slot;
      coin.creator = event.creator;
      coin.createPrice = priceOf(event.virtual_quote_reserves, event.virtual_token_reserves);
      applyReserves(coin, event.slot,
        event.virtual_quote_reserves, event.virtual_token_reserves, '0');
    } else if (event.event === 'TradeEvent') {
      if (coin.creator === null) coin.creator = event.creator;
      if (!event.is_buy && event.user === coin.creator) coin.creatorSold = true;
      applyReserves(coin, event.slot,
        event.virtual_quote_reserves, event.virtual_token_reserves, event.real_quote_reserves);
      coin.recent.push({ buy: event.is_buy, sol: Number(event.quote_amount ?? event.sol_amount) / SOL });
      if (coin.recent.length > FLOW_TRADES) coin.recent.shift();
      if (!seenCandidate.has(event.mint)) {
        seenCandidate.add(event.mint);
        candidates.push(event.mint);
      }
    } else if (event.event === 'CompleteEvent') {
      coin.complete = true;
    }
  }

  const orders: OrderOut[] = [];
  exitOrders(orders, slot);
  entryOrders(orders, slot, candidates);
  return orders.slice(0, MAX_ORDERS_PER_BATCH);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cashLamports = Number(msg.capital.lamports);
    } else if (msg.type === 'batch') {
      const orders = applyBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
