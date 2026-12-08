// The price signer. Reads HIP-4 from Hyperliquid's public API and signs what it read (EIP-712),
// for the PriceFeed contract to check. It holds a signing key and nothing else: no funds, no gas.
// It never signs a value a caller hands it, only what it read itself (or, as a co-signer, a
// value it has checked against its own reading).
//   GET  /api/prices                    who am I: signer address, feed, chain
//   GET  /api/prices?ids=1480,58044     signed Yes mids for the outcomes that have a usable book
//   GET  /api/prices?result=1480        signed result, once Hyperliquid has settled the outcome
//   GET  /api/prices?market=1480&key=…  signed close time and question, to open the market
//                                       (needs LIST_KEY when the server has one: listing is the operator's call)
//   POST /api/prices  {ids,px,observedAt}   co-sign prices another signer produced, if they match
// Environment: SIGNER_KEY (required), FEED and CHAIN_ID (or a deployment.json next to the site),
// LIST_KEY (optional secret required to get a market sheet signed), HL_API (tests only), MIN_DEPTH (contracts required on each side of the book, default 100).
import { privateKeyToAccount } from 'viem/accounts';
import { parseUnits, isAddress, keccak256, toBytes } from 'viem';
import { describe } from './describe.mjs';

const MAX_SPREAD = 0.05, MIN_MID = 0.005, MAX_MID = 0.995;
const MAX_IDS = 100, COSIGN_PX = 0.01, COSIGN_S = 20;
// a book this thin can be pushed around with a few orders: no signature for it
const DEPTH_BAND = 0.03, MIN_DEPTH = Number(process.env.MIN_DEPTH || 100);
const TYPES = {
  Prices: [{ name: 'ids', type: 'uint32[]' }, { name: 'px', type: 'uint128[]' }, { name: 'observedAt', type: 'uint64' }],
  Result: [{ name: 'id', type: 'uint32' }, { name: 'fraction', type: 'uint128' }, { name: 'round', type: 'uint8' }],
  Market: [{ name: 'id', type: 'uint32' }, { name: 'closeTime', type: 'uint64' }, { name: 'questionHash', type: 'bytes32' }],
};

let account, dom;
let olds = [];
function signer() {
  if (account) return account;
  const k = (process.env.SIGNER_KEY || '').trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(k)) throw Object.assign(new Error('SIGNER_KEY is not set on this server.'), { code: 503 });
  return (account = privateKeyToAccount(k.startsWith('0x') ? k : '0x' + k));
}

async function domain(host, feed) {
  if (!dom) {
    let cur = process.env.FEED, chainId = Number(process.env.CHAIN_ID || 0), prev = (process.env.PREVIOUS_FEEDS || '').split(',');
    if (!cur || !chainId) {
      const r = await fetch(`${/^(localhost|127\.)/.test(host) ? 'http' : 'https'}://${host}/deployment.json`).catch(() => null);
      const j = r && r.ok ? await r.json().catch(() => null) : null;
      cur = cur || j?.feed; chainId = chainId || Number(j?.chainId || 0);
      if (Array.isArray(j?.previousFeeds)) prev = prev.concat(j.previousFeeds);
    }
    if (!isAddress(cur || '') || !chainId) throw Object.assign(new Error('The contracts are not deployed yet.'), { code: 503 });
    dom = { name: 'Diogenes PriceFeed', version: '1', chainId, verifyingContract: cur };
    // feeds of earlier deployments: their markets still need prices and results until they are settled
    olds = prev.filter((x) => isAddress(String(x || '').trim())).map((x) => String(x).trim().toLowerCase());
  }
  if (!feed || feed.toLowerCase() === dom.verifyingContract.toLowerCase()) return dom;
  if (!olds.includes(feed.toLowerCase())) throw Object.assign(new Error('Unknown price feed.'), { code: 400 });
  return { ...dom, verifyingContract: feed };
}

async function hl(body) {
  const r = await fetch(process.env.HL_API || 'https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw Object.assign(new Error(`Hyperliquid API ${r.status}`), { code: 502 });
  return r.json();
}

// the Yes mid of one outcome, or null when the book cannot be trusted
async function mid(id) {
  const b = await hl({ type: 'l2Book', coin: `#${id * 10}` });
  const bid = b?.levels?.[0]?.[0]?.px, ask = b?.levels?.[1]?.[0]?.px;
  if (bid == null || ask == null) return null;
  const lo = Number(bid), hi = Number(ask), m = (lo + hi) / 2;
  if (!(hi > lo) || hi - lo > MAX_SPREAD || m < MIN_MID || m > MAX_MID) return null;
  const depth = (side, near) => (b.levels[side] || []).filter((l) => near(Number(l.px))).reduce((a, l) => a + Number(l.sz || 0), 0);
  if (depth(0, (px) => px >= m - DEPTH_BAND) < MIN_DEPTH || depth(1, (px) => px <= m + DEPTH_BAND) < MIN_DEPTH) return null;
  return m;
}
const e18 = (x) => parseUnits(x.toFixed(6), 18);
const parseIds = (s) => [...new Set(String(s || '').split(',').filter((x) => /^\d{1,9}$/.test(x)).map(Number))].sort((a, b) => a - b).slice(0, MAX_IDS);

async function prices(host, ids, feed) {
  const mids = await Promise.all(ids.map((id) => mid(id).catch(() => null)));
  const ok = ids.map((id, i) => [id, mids[i]]).filter(([, m]) => m != null);
  if (!ok.length) return { ids: [], px: [], observedAt: 0, sigs: [], skipped: ids };
  const msg = { ids: ok.map(([id]) => id), px: ok.map(([, m]) => e18(m)), observedAt: BigInt(Math.floor(Date.now() / 1000)) };
  const a = signer(), sig = await a.signTypedData({ domain: await domain(host, feed), types: TYPES, primaryType: 'Prices', message: msg });
  return { ids: msg.ids, px: msg.px.map(String), observedAt: Number(msg.observedAt), sigs: [{ signer: a.address, sig }], skipped: ids.filter((id) => !msg.ids.includes(id)) };
}

async function cosign(host, body) {
  const ids = (body.ids || []).map(Number), px = (body.px || []).map((x) => BigInt(x)), at = Number(body.observedAt);
  if (!ids.length || ids.length > MAX_IDS || ids.length !== px.length || ids.some((x) => !Number.isInteger(x) || x < 0)) throw Object.assign(new Error('Bad request.'), { code: 400 });
  if (Math.abs(Date.now() / 1000 - at) > COSIGN_S) throw Object.assign(new Error('These prices are too old to co-sign.'), { code: 409 });
  const mine = await Promise.all(ids.map((id) => mid(id)));
  for (let i = 0; i < ids.length; i++) {
    if (mine[i] == null || Math.abs(Number(px[i]) / 1e18 - mine[i]) > COSIGN_PX) throw Object.assign(new Error(`Outcome ${ids[i]}: the price does not match what this signer reads.`), { code: 409 });
  }
  const a = signer(), sig = await a.signTypedData({ domain: await domain(host), types: TYPES, primaryType: 'Prices', message: { ids, px, observedAt: BigInt(at) } });
  return { signer: a.address, sig };
}

async function result(host, id, round, feed) {
  const s = await hl({ type: 'settledOutcome', outcome: id });
  if (s?.settleFraction == null) return { id, settled: false };
  const fraction = parseUnits(String(s.settleFraction), 18);
  if (fraction < 0n || fraction > 10n ** 18n) throw Object.assign(new Error('Unexpected result from Hyperliquid.'), { code: 502 });
  const a = signer(), sig = await a.signTypedData({ domain: await domain(host, feed), types: TYPES, primaryType: 'Result', message: { id, fraction, round } });
  return { id, settled: true, fraction: String(fraction), round, sigs: [{ signer: a.address, sig }] };
}

async function market(host, id) {
  const meta = await hl({ type: 'outcomeMeta' });
  const o = (meta.outcomes || []).find((x) => x.outcome === id);
  if (!o) throw Object.assign(new Error('Not a live HIP-4 outcome.'), { code: 404 });
  const d = describe(o, meta);
  if (!d || !d.close) throw Object.assign(new Error('This outcome cannot be named from its metadata.'), { code: 422 });
  if (d.close <= Date.now() / 1000) throw Object.assign(new Error('This outcome has already closed.'), { code: 409 });
  const a = signer(), sig = await a.signTypedData({ domain: await domain(host), types: TYPES, primaryType: 'Market', message: { id, closeTime: BigInt(d.close), questionHash: keccak256(toBytes(d.q)) } });
  return { id, closeTime: d.close, question: d.q, sigs: [{ signer: a.address, sig }] };
}

export default async function handler(req, res) {
  const send = (code, body, cache) => {
    res.statusCode = code;
    res.setHeader('content-type', 'application/json');
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('cache-control', cache || 'no-store');
    res.end(JSON.stringify(body));
  };
  try {
    if (req.method === 'OPTIONS') return send(204, {});
    const host = req.headers.host || '', q = new URL(req.url, 'http://x').searchParams;
    if (req.method === 'POST') {
      let body = req.body;
      if (body == null) { let raw = ''; for await (const c of req) { raw += c; if (raw.length > 20000) throw Object.assign(new Error('Too large.'), { code: 413 }); } body = raw; }
      if (typeof body === 'string') body = JSON.parse(body || '{}');
      return send(200, await cosign(host, body));
    }
    if (req.method !== 'GET') return send(405, { error: 'GET or POST.' });
    const feed = q.get('feed') || undefined; // an earlier deployment's feed, when settling its last markets
    if (q.has('result')) {
      const id = Number(q.get('result')), round = q.get('round') === '1' ? 1 : 0;
      if (!Number.isInteger(id) || id < 0) return send(400, { error: 'Bad outcome id.' });
      return send(200, await result(host, id, round, feed), 'public, s-maxage=30, max-age=0');
    }
    if (q.has('market')) {
      const id = Number(q.get('market')), need = (process.env.LIST_KEY || '').trim();
      if (need && q.get('key') !== need) return send(403, { error: 'Listing a market needs the listing key.' });
      if (!Number.isInteger(id) || id < 0) return send(400, { error: 'Bad outcome id.' });
      return send(200, await market(host, id));
    }
    if (q.has('ids')) {
      const ids = parseIds(q.get('ids'));
      if (!ids.length) return send(400, { error: 'No outcome ids.' });
      return send(200, await prices(host, ids, feed), 'public, s-maxage=8, max-age=0');
    }
    const d = await domain(host);
    return send(200, { signer: signer().address, feed: d.verifyingContract, chainId: d.chainId });
  } catch (e) {
    return send(e.code || 500, { error: e.code ? e.message : 'Signer error.' });
  }
}
