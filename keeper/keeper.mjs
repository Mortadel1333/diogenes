// Market admin. Nothing here runs in a loop: prices reach the chain with each trade,
// signed by the price signer. This tool lists markets and helps settle them.
//   node keeper.mjs list [text]        HIP-4 outcomes you can mirror (filter by text)
//   node keeper.mjs add <id> [...ids]  open a market (one transaction each)
//   node keeper.mjs auto [n] [text]    open up to n outcomes (default 30) that have a usable book, soonest first
//   node keeper.mjs settle             carry over results, finalize and settle what is due
import { encodeFunctionData, parseAbi } from 'viem';
import { clients, deployment, load, hl, signed, packSigs } from './common.mjs';

const feedAbi = load('PriceFeed').abi, exAbi = load('OutcomeExchange').abi;
// the first deployment's feed returns two fields fewer here
const resultsV1 = parseAbi(['function results(uint32) view returns (uint128 fraction, uint64 postedAt, bool posted, bool challenged, bool reposted, bool finalized)']);

import { describe } from '../signer/describe.mjs';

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
    const [fraction, postedAt, posted, challenged, , finalized] = await c.pub.readContract({ address: dep.feed, abi: (dep.version || 1) >= 2 ? feedAbi : resultsV1, functionName: 'results', args: [id] });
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
    if (!d || (f && !d.q.toLowerCase().includes(f))) continue;
    console.log(String(o.outcome).padStart(7), d.close ? new Date(d.close * 1000).toISOString().slice(0, 16) : '      no date     ', d.q);
  }
} else if (cmd === 'add') {
  const c = clients(), dep = deployment();
  const meta = await hl({ type: 'outcomeMeta' });
  for (const a of args.filter((x) => /^\d+$/.test(x))) {
    const id = Number(a), o = meta.outcomes.find((x) => x.outcome === id);
    if (!o) { console.log(`${id}: not a live HIP-4 outcome`); continue; }
    // the signer reads the question and the close time on Hyperliquid, and signs them
    let m;
    try { m = await signed(`market=${id}${process.env.LIST_KEY ? `&key=${encodeURIComponent(process.env.LIST_KEY)}` : ''}`); } catch (e) { console.log(`${id}: ${e.message}`); continue; }
    const p = await signed(`ids=${id}`);
    if (!p.ids.includes(id)) { console.log(`${id}: no usable HIP-4 book right now (empty, too wide or too thin), not listed`); continue; }
    const call = encodeFunctionData({ abi: exAbi, functionName: 'createMarket', args: [id, BigInt(m.closeTime), m.question, packSigs(m.sigs)] });
    await send(c, dep.exchange, exAbi, 'withPrices', [p.ids, p.px.map(BigInt), BigInt(p.observedAt), packSigs(p.sigs), call]);
    console.log(`${id}: market open: ${m.question}`);
  }
} else if (cmd === 'auto') {
  // opens every HIP-4 outcome that has a usable book right now, soonest first, up to a limit
  const c = clients(), dep = deployment();
  const want = Number(args.find((x) => /^\d+$/.test(x)) || 30), f = (args.find((x) => !/^\d+$/.test(x)) || '').toLowerCase();
  const meta = await hl({ type: 'outcomeMeta' });
  const have = new Set((await c.pub.readContract({ address: dep.exchange, abi: exAbi, functionName: 'markets' })).map((m) => Number(m.id)));
  // every trading market costs the signer one Hyperliquid call per price refresh: keep the total modest
  // the contract allows 64 markets open at once (MAX_ACTIVE): stop at 60 to leave room. Settled markets free their place.
  const open = (await c.pub.readContract({ address: dep.exchange, abi: exAbi, functionName: 'active' })).length;
  const TOTAL = 60, limit = Math.max(0, Math.min(want, TOTAL - open));
  if (!limit) { console.log(`${open} markets are open. The tool stops at ${TOTAL}: the contract allows 64 at once. Settle closed markets to free places.`); process.exit(0); }
  const now = Math.floor(Date.now() / 1000);
  const cand = meta.outcomes.map((o) => ({ id: o.outcome, d: describe(o, meta) }))
    .filter((x) => x.d && !have.has(x.id) && x.d.close > now + 2 * 3600 && (!f || x.d.q.toLowerCase().includes(f)))
    .sort((a, b) => a.d.close - b.d.close);
  console.log(`${cand.length} outcomes not listed yet. Checking their books...`);
  const key = process.env.LIST_KEY ? `&key=${encodeURIComponent(process.env.LIST_KEY)}` : '';
  let opened = 0, thin = 0;
  for (let i = 0; i < cand.length && opened < limit; i += 15) {
    const chunk = cand.slice(i, i + 15);
    let p; try { p = await signed(`ids=${chunk.map((x) => x.id).join(',')}`); } catch { p = { ids: [] }; }
    for (const x of chunk) {
      if (opened >= limit) break;
      if (!p.ids.includes(x.id)) { thin++; continue; }
      try {
        const m = await signed(`market=${x.id}${key}`), one = await signed(`ids=${x.id}`);
        if (!one.ids.includes(x.id)) { thin++; continue; }
        const call = encodeFunctionData({ abi: exAbi, functionName: 'createMarket', args: [x.id, BigInt(m.closeTime), m.question, packSigs(m.sigs)] });
        await send(c, dep.exchange, exAbi, 'withPrices', [one.ids, one.px.map(BigInt), BigInt(one.observedAt), packSigs(one.sigs), call]);
        opened++; console.log(`${String(x.id).padStart(7)} open: ${m.question}`);
      } catch (e) {
        if (/TooMany/.test(e.message)) { console.log('The exchange is full (64 markets trading at once). Settle finished markets to free places.'); i = cand.length; break; }
        console.log(`${String(x.id).padStart(7)} skipped: ${(e.shortMessage || e.message).split('\n')[0]}`);
      }
    }
  }
  console.log(`\nOpened ${opened}. Skipped ${thin} whose HIP-4 book is empty, too wide or too thin right now.`);
} else if (cmd === 'settle') {
  const c = clients(), dep = deployment();
  await settlePass(c, dep);
} else if (cmd) {
  console.log('Commands: list [text] | add <id> [...ids] | auto [n] [text] | settle');
}
