// Market admin. Nothing here runs in a loop: prices reach the chain with each trade,
// signed by the price signer. This tool lists markets and helps settle them.
//   node keeper.mjs list [text]        HIP-4 outcomes you can mirror (filter by text)
//   node keeper.mjs add <id> [...ids]  open a market (one transaction each)
//   node keeper.mjs settle             carry over results, finalize and settle what is due
import { encodeFunctionData } from 'viem';
import { clients, deployment, load, hl, signed, packSigs } from './common.mjs';

const feedAbi = load('PriceFeed').abi, exAbi = load('OutcomeExchange').abi;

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

async function send(c, address, abi, functionName, args) {
  const hash = await c.wallet.writeContract({ address, abi, functionName, args });
  const rc = await c.pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error(`${functionName} reverted (${hash})`);
  return hash;
}

export async function settlePass(c, dep) {
  const ms = await c.pub.readContract({ address: dep.exchange, abi: exAbi, functionName: 'markets' });
  const now = Number((await c.pub.getBlock()).timestamp);
  const win = Number(await c.pub.readContract({ address: dep.feed, abi: feedAbi, functionName: 'CHALLENGE_WINDOW' }));
  for (const m of ms) {
    if (m.settled || now < Number(m.closeTime)) continue;
    const id = m.id;
    const [fraction, postedAt, posted, challenged, , finalized] = await c.pub.readContract({ address: dep.feed, abi: feedAbi, functionName: 'results', args: [id] });
    if (!posted && !finalized) {
      const r = await signed(`result=${id}${challenged ? '&round=1' : ''}`);
      if (!r.settled) { console.log(`${id}: Hyperliquid has not settled it yet`); continue; }
      const h = await send(c, dep.feed, feedAbi, 'postResult', [id, BigInt(r.fraction), packSigs(r.sigs)]);
      console.log(`${id}: result ${Number(r.fraction) / 1e18} posted${challenged ? ' (replacement)' : ''}  ${h}`);
    } else if (posted && !finalized) {
      if (now <= Number(postedAt) + win) { console.log(`${id}: in its challenge window`); continue; }
      await send(c, dep.feed, feedAbi, 'finalize', [id]);
      await send(c, dep.exchange, exAbi, 'settle', [id]);
      console.log(`${id}: finalized and settled at ${Number(fraction) / 1e18}`);
    } else {
      await send(c, dep.exchange, exAbi, 'settle', [id]);
      console.log(`${id}: settled`);
    }
  }
}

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
    const p = await signed(`ids=${id}`);
    if (!p.ids.includes(id)) { console.log(`${id}: no usable HIP-4 book right now (empty or too wide), not listed`); continue; }
    const call = encodeFunctionData({ abi: exAbi, functionName: 'createMarket', args: [id, BigInt(d.close), d.q] });
    await send(c, dep.exchange, exAbi, 'withPrices', [p.ids, p.px.map(BigInt), BigInt(p.observedAt), packSigs(p.sigs), call]);
    console.log(`${id}: market open: ${d.q}`);
  }
} else if (cmd === 'settle') {
  const c = clients(), dep = deployment();
  await settlePass(c, dep);
} else if (cmd) {
  console.log('Commands: list [text] | add <id> [...ids] | settle');
}
