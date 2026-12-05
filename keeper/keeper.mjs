// The keeper: copies HIP-4 prices and results from Hyperliquid to the PriceFeed on Elysium.
//   node keeper.mjs list [text]        HIP-4 outcomes you can mirror (filter by text)
//   node keeper.mjs add <id> [...ids]  post the price, then open the market
//   node keeper.mjs run                loop: prices, results, finalize, settle
//   node keeper.mjs once               one pass of the loop
import { parseUnits } from 'viem';
import { clients, deployment, load, hl } from './common.mjs';

const MAX_SPREAD = 0.05, MIN_MID = 0.005, MAX_MID = 0.995;
const MOVE = 0.005, REPOST_S = 480, LOOP_MS = Number(process.env.LOOP_MS || 20000);

const feedAbi = load('PriceFeed').abi, exAbi = load('OutcomeExchange').abi;

// ---------- Hyperliquid ----------
export async function mid(id) {
  const b = await hl({ type: 'l2Book', coin: `#${id * 10}` });
  const bid = b?.levels?.[0]?.[0]?.px, ask = b?.levels?.[1]?.[0]?.px;
  if (bid == null || ask == null) return { skip: 'no bid or no ask' };
  const lo = Number(bid), hi = Number(ask);
  if (hi - lo > MAX_SPREAD) return { skip: `spread ${(hi - lo).toFixed(3)} wider than ${MAX_SPREAD}` };
  const m = (lo + hi) / 2;
  if (m < MIN_MID || m > MAX_MID) return { skip: `mid ${m} outside ${MIN_MID} to ${MAX_MID}` };
  return { mid: m };
}

const kv = (d) => Object.fromEntries((d || '').split('|').map((p) => { const i = p.indexOf(':'); return [p.slice(0, i), p.slice(i + 1)]; }));
const ts = (s) => { // 20261113-0600, UTC
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(s || '');
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000 : 0;
};
const clean = (s) => (s || '').replace(/^template:/, '');

// Turn HIP-4 metadata into a question and a close time.
export function describe(o, meta) {
  const d = kv(o.description);
  if (d.class === 'priceBinary') {
    const t = ts(d.expiry);
    return { q: `${d.underlying} above $${Number(d.targetPrice).toLocaleString('en-US')} at ${new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`, close: t };
  }
  if (d.threshold && d.time) {
    const t = ts(d.time);
    return { q: `${clean(d.priceDescription || d.perp)} above ${d.threshold} at ${new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`, close: t };
  }
  const qn = (meta.questions || []).find((q) => (q.namedOutcomes || []).includes(o.outcome) || q.fallbackOutcome === o.outcome);
  if (qn) {
    const qd = kv(qn.description);
    const what = qd.participantA && qd.participantB ? `${qd.participantA} vs ${qd.participantB}` : [qd.competition, qd.season].filter(Boolean).join(' ') || clean(qn.name);
    const pick = qn.fallbackOutcome === o.outcome ? 'Other' : clean(o.name);
    return { q: `${what}: ${pick}`, close: ts(qd.scheduledStart) || ts(qd.resolutionDeadline) || ts(d.resolutionDeadline) };
  }
  return { q: clean(o.name) + (o.description ? ` (${o.description})` : ''), close: ts(d.expiry) || ts(d.time) || ts(d.resolutionDeadline) };
}

// ---------- chain ----------
const e18 = (x) => parseUnits(x.toFixed(6), 18);
async function send(c, address, abi, functionName, args) {
  const hash = await c.wallet.writeContract({ address, abi, functionName, args });
  const rc = await c.pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${functionName} reverted (${hash})`);
  return hash;
}

async function postPrices(c, dep, items) {
  if (!items.length) return;
  const now = Number((await c.pub.getBlock()).timestamp);
  for (let i = 0; i < items.length; i += 64) {
    const part = items.slice(i, i + 64);
    const h = await send(c, dep.feed, feedAbi, 'post', [part.map((x) => x.id), part.map((x) => e18(x.mid)), BigInt(now)]);
    console.log(`posted ${part.length} price(s): ${part.map((x) => `${x.id}=${x.mid.toFixed(4)}`).join(' ')}  ${h}`);
  }
}

export async function pass(c, dep) {
  const ms = await c.pub.readContract({ address: dep.exchange, abi: exAbi, functionName: 'markets' });
  const now = Number((await c.pub.getBlock()).timestamp);
  const toPost = [];
  for (const m of ms) {
    if (m.settled) continue;
    const id = m.id;
    if (now < Number(m.closeTime)) {
      let r;
      try { r = await mid(id); } catch (e) { console.log(`${id}: ${e.message}`); continue; }
      if (r.skip) { console.log(`${id}: skipped, ${r.skip}`); continue; }
      const last = Number(m.hip4Px) / 1e18, age = now - Number(m.observedAt);
      if (Math.abs(r.mid - last) >= MOVE || age >= REPOST_S) toPost.push({ id, mid: r.mid });
      continue;
    }
    // closed: carry the result over
    const res = await c.pub.readContract({ address: dep.feed, abi: feedAbi, functionName: 'results', args: [id] });
    const [fraction, postedAt, posted, , , finalized] = res;
    if (!posted && !finalized) {
      let s;
      try { s = await hl({ type: 'settledOutcome', outcome: id }); } catch { continue; }
      if (s?.settleFraction == null) continue; // Hyperliquid has not settled it yet
      const h = await send(c, dep.feed, feedAbi, 'postResult', [id, parseUnits(String(s.settleFraction), 18)]);
      console.log(`${id}: result ${s.settleFraction} posted (${s.details || ''})  ${h}`);
    } else if (posted && !finalized) {
      const win = Number(await c.pub.readContract({ address: dep.feed, abi: feedAbi, functionName: 'CHALLENGE_WINDOW' }));
      if (now > Number(postedAt) + win) {
        await send(c, dep.feed, feedAbi, 'finalize', [id]);
        await send(c, dep.exchange, exAbi, 'settle', [id]);
        console.log(`${id}: finalized and settled at ${Number(fraction) / 1e18}`);
      }
    } else if (finalized) {
      await send(c, dep.exchange, exAbi, 'settle', [id]);
      console.log(`${id}: settled`);
    }
  }
  await postPrices(c, dep, toPost);
}

// ---------- CLI ----------
const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'list') {
  const meta = await hl({ type: 'outcomeMeta' });
  const f = (args[0] || '').toLowerCase();
  for (const o of meta.outcomes) {
    const d = describe(o, meta);
    if (f && !d.q.toLowerCase().includes(f)) continue;
    console.log(String(o.outcome).padStart(7), d.close ? new Date(d.close * 1000).toISOString().slice(0, 16) : '      no date     ', d.q);
  }
} else if (cmd === 'add') {
  const c = clients(), dep = deployment();
  const meta = await hl({ type: 'outcomeMeta' });
  for (const a of args.filter((x) => /^\d+$/.test(x))) {
    const id = Number(a), o = meta.outcomes.find((x) => x.outcome === id);
    if (!o) { console.log(`${id}: not a live HIP-4 outcome`); continue; }
    const d = describe(o, meta);
    if (!d.close) { console.log(`${id}: no close time in the metadata, skipped`); continue; }
    const r = await mid(id);
    if (r.skip) { console.log(`${id}: ${r.skip}, not listed`); continue; }
    await postPrices(c, dep, [{ id, mid: r.mid }]);
    await send(c, dep.exchange, exAbi, 'createMarket', [id, BigInt(d.close), d.q]);
    console.log(`${id}: market open: ${d.q}`);
  }
} else if (cmd === 'run' || cmd === 'once') {
  const c = clients(), dep = deployment();
  console.log(`keeper ${c.account.address}, exchange ${dep.exchange}`);
  do {
    try { await pass(c, dep); } catch (e) { console.error('pass failed:', e.shortMessage || e.message); }
    if (cmd === 'run') await new Promise((r) => setTimeout(r, LOOP_MS));
  } while (cmd === 'run');
} else if (cmd) {
  console.log('Commands: list [text] | add <id> [...ids] | run | once');
}
