// GET /api/leaderboard          every wallet that traded, ranked by volume
// GET /api/leaderboard?sort=pnl  ranked by profit or loss
//
// Built from the exchange's and the parlay contract's own events, nothing else. Volume is the USDC a wallet put
// through trades and parlay stakes. Profit or loss is cash out minus cash in, plus what the wallet still holds,
// valued at the current HIP-4 price (or at the result once a market is settled).
import { parseAbiItem } from 'viem';
import { chain, snapshot, reply, query, hostOf } from './core.mjs';

const EV = {
  Trade: parseAbiItem('event Trade(uint32 indexed id, address indexed user, bool buy, bool yes, uint256 shares, uint256 usdc, uint256 fee)'),
  Split: parseAbiItem('event Split(uint32 indexed id, address indexed user, uint256 amount)'),
  Merge: parseAbiItem('event Merge(uint32 indexed id, address indexed user, uint256 amount)'),
  Redeemed: parseAbiItem('event Redeemed(uint32 indexed id, address indexed user, uint256 usdc)'),
  Opened: parseAbiItem('event Opened(uint256 indexed ticket, address indexed owner, uint256 stake, uint256 shares)'),
  Lost: parseAbiItem('event Lost(uint256 indexed ticket, uint8 leg)'),
  Cashed: parseAbiItem('event Cashed(uint256 indexed ticket, uint8 leg, uint256 cash)'),
  Claimed: parseAbiItem('event Claimed(uint256 indexed ticket, uint256 cash)'),
};
const BUDGET = 7000; // ms one request may spend reading logs; the next request carries on where this one stopped

// what has been read so far, kept while this instance stays warm
let seen = { key: '', next: 0n, span: 0n, logs: [] };

async function catchUp(host) {
  const { dep, pub } = await chain(host);
  const key = `${dep.exchange}:${dep.parlay}`;
  if (seen.key !== key) seen = { key, next: BigInt(dep.block || 0), span: 0n, logs: [] };
  const head = (await pub.getBlockNumber()) - 2n, t0 = Date.now();
  const address = [dep.exchange, dep.parlay], events = Object.values(EV);
  let span = seen.span || head - seen.next + 1n;
  while (seen.next <= head && Date.now() - t0 < BUDGET) {
    const to = seen.next + span - 1n > head ? head : seen.next + span - 1n;
    try {
      const got = await pub.getLogs({ address, events, fromBlock: seen.next, toBlock: to });
      seen.logs.push(...got.map((l) => ({ a: l.address.toLowerCase(), e: l.eventName, x: l.args, b: l.blockNumber, i: l.logIndex })));
      seen.next = to + 1n; seen.span = span;
    } catch (e) {
      if (span <= 500n) throw e; // the node refuses even a small window: give up rather than loop
      span /= 2n; // the public RPC limits how many blocks one query may span
    }
  }
  return { dep, head, complete: seen.next > head };
}

export async function board(host) {
  const [{ dep, head, complete }, S] = await Promise.all([catchUp(host), snapshot(host)]);
  const U = (x) => Number(x) / 1e6, parlay = dep.parlay.toLowerCase();
  const W = new Map(), who = (a) => { a = a.toLowerCase(); if (!W.has(a)) W.set(a, { wallet: a, volume: 0, trades: 0, parlays: 0, cash: 0, pos: new Map(), tickets: new Map() }); return W.get(a); };
  const slot = (w, id, yes) => { const k = `${id}:${yes ? 'y' : 'n'}`; if (!w.pos.has(k)) w.pos.set(k, { id: Number(id), yes, n: 0, cost: 0 }); return w.pos.get(k); };
  const owner = new Map();
  for (const l of [...seen.logs].sort((p, q) => (p.b === q.b ? p.i - q.i : p.b < q.b ? -1 : 1))) {
    const x = l.x;
    if (l.e === 'Trade') {
      if (x.user.toLowerCase() === parlay) continue; // a parlay's own trades: counted on the ticket's owner below
      const w = who(x.user), p = slot(w, x.id, x.yes), n = U(x.shares), usd = U(x.usdc);
      w.volume += usd; w.trades++;
      if (x.buy) { w.cash -= usd; p.n += n; p.cost += usd; } else { w.cash += usd; const f = p.n > 0 ? Math.min(1, n / p.n) : 1; p.cost -= p.cost * f; p.n = Math.max(0, p.n - n); }
    } else if (l.e === 'Split' || l.e === 'Merge') {
      if (x.user.toLowerCase() === parlay) continue;
      const w = who(x.user), n = U(x.amount), k = l.e === 'Split' ? 1 : -1;
      w.cash -= k * n;
      for (const yes of [true, false]) { const p = slot(w, x.id, yes); p.n = Math.max(0, p.n + k * n); p.cost = Math.max(0, p.cost + k * n / 2); }
    } else if (l.e === 'Redeemed') {
      if (x.user.toLowerCase() === parlay) continue;
      const w = who(x.user); w.cash += U(x.usdc);
      for (const yes of [true, false]) { const p = slot(w, x.id, yes); p.n = 0; p.cost = 0; }
    } else if (l.e === 'Opened') {
      const w = who(x.owner), stake = U(x.stake); owner.set(String(x.ticket), w);
      w.volume += stake; w.parlays++; w.cash -= stake; w.tickets.set(String(x.ticket), stake);
    } else if (l.e === 'Lost') { owner.get(String(x.ticket))?.tickets.delete(String(x.ticket)); }
    else if (l.e === 'Cashed') { owner.get(String(x.ticket))?.tickets.set(String(x.ticket), U(x.cash)); }
    else if (l.e === 'Claimed') { const w = owner.get(String(x.ticket)); if (w) { w.tickets.delete(String(x.ticket)); w.cash += U(x.cash); } }
  }
  const mk = new Map(S.markets.map((m) => [m.id, m]));
  const rows = [...W.values()].map((w) => {
    let held = 0;
    for (const p of w.pos.values()) {
      if (p.n <= 0) continue;
      const m = mk.get(p.id), yes = m?.result ?? m?.yes; // settled: the result; open: the HIP-4 price; otherwise unknown
      held += yes == null ? p.cost : p.n * (p.yes ? yes : 1 - yes); // no price to value it with: counted at what it cost
    }
    for (const v of w.tickets.values()) held += v; // a running parlay is counted at its stake until it wins or loses
    const r2 = (v) => Math.round(v * 100) / 100;
    return { wallet: w.wallet, volumeUsdc: r2(w.volume), trades: w.trades, parlays: w.parlays, pnlUsdc: r2(w.cash + held) };
  });
  return { updatedAt: new Date().toISOString(), complete, readUpToBlock: Number(complete ? head : seen.next - 1n), wallets: rows.length, rows };
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return reply(res, 204, null);
  if (req.method !== 'GET') return reply(res, 405, { error: 'GET only.' });
  try {
    const q = query(req), B = await board(hostOf(req)), k = q.sort === 'pnl' ? 'pnlUsdc' : 'volumeUsdc';
    const rows = [...B.rows].sort((a, b) => b[k] - a[k] || b.trades - a.trades).map((r, i) => ({ rank: i + 1, ...r }));
    return reply(res, 200, { ...B, sortedBy: k === 'pnlUsdc' ? 'pnl' : 'volume', rows,
      notes: ['Volume: USDC put through trades and parlay stakes.', 'Profit or loss: cash out minus cash in, plus what the wallet still holds at the current HIP-4 price. A running parlay counts at its stake.', ...(B.complete ? [] : ['Still reading the chain: ask again in a few seconds for the full list.'])] },
      B.complete ? 'public, s-maxage=30, stale-while-revalidate=300, max-age=0' : 'no-store');
  } catch (e) {
    if (process.env.DEBUG_API) console.error(e);
    return reply(res, e.code || 502, { error: e.code ? e.message : 'Could not read Elysium right now. Try again in a moment.' });
  }
}
