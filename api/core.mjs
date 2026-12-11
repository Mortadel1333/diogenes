// Diogenes public API: read-only views of the exchange, plus unsigned transactions an agent can hand to a wallet.
// It holds no key and signs nothing. Signed prices come from the price signer, exactly as the app gets them.
import { createPublicClient, http, encodeFunctionData, decodeFunctionResult, formatUnits, parseUnits, isAddress } from 'viem';
import exAbi from './OutcomeExchange.abi.json' with { type: 'json' };
import parlayAbi from './Parlay.abi.json' with { type: 'json' };

const RPC = process.env.RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
const erc20 = [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }];
const U = (x) => Number(formatUnits(x, 6)); // USDC and shares both use 6 decimals
const P = (x) => Number(formatUnits(x, 18)); // prices are 18-decimal fractions of a dollar
const err = (code, message) => Object.assign(new Error(message), { code });
const base = (host) => `${/^(localhost|127\.)/.test(host) ? 'http' : 'https'}://${host}`;

const CRYPTO = new Set(['BTC', 'ETH', 'HYPE', 'SOL', 'ZEC', 'XRP', 'DOGE', 'BNB', 'SUI', 'AVAX', 'LINK', 'PUMP', 'FARTCOIN', 'ENA', 'AAVE', 'LTC', 'ADA', 'TON']);
const MACRO = new Set(['SP500', 'XYZ100', 'GOLD', 'SILVER', 'CL', 'BRENT', 'NATGAS', 'COPPER', 'EUR', 'JPY', 'DXY']);
function category(q) {
  const m = /^(\S+) above /.exec(q);
  if (m) return CRYPTO.has(m[1]) ? 'crypto' : MACRO.has(m[1]) ? 'macro' : 'stocks';
  return / vs |winner/i.test(q) ? 'sports' : 'other';
}

let dep, pub;
async function deployment(host) {
  if (!dep) {
    const r = await fetch(`${base(host)}/deployment.json`).catch(() => null);
    const j = r && r.ok ? await r.json().catch(() => null) : null;
    if (!j || !isAddress(j.exchange || '')) throw err(503, 'The contracts are not deployed yet.');
    dep = j;
    pub = createPublicClient({ transport: http(RPC) });
  }
  return dep;
}

// the public RPC refuses bursts: a few calls at a time, with one retry
async function gentle(jobs, width = 3) {
  const out = new Array(jobs.length);
  let next = 0;
  const run = async () => {
    for (let i = next++; i < jobs.length; i = next++) {
      try { out[i] = await jobs[i](); } catch { await new Promise((r) => setTimeout(r, 350)); out[i] = await jobs[i](); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, run));
  return out;
}

/** Signed HIP-4 prices for these markets, from the same signer the app uses. Markets it refuses to price are left out. */
async function signedPrices(host, ids) {
  if (!ids.length) return { ids: [], px: [], observedAt: 0, sigs: '0x' };
  const r = await fetch(`${base(host)}/api/prices?ids=${ids.join(',')}`);
  if (!r.ok) throw err(502, 'The price signer did not answer.');
  const j = await r.json();
  const sigs = '0x' + [...j.sigs].sort((a, b) => (a.signer.toLowerCase() < b.signer.toLowerCase() ? -1 : 1)).map((x) => x.sig.slice(2)).join('');
  return { ids: j.ids, px: j.px.map(BigInt), observedAt: BigInt(j.observedAt), sigs };
}

/** The live deployment and a client to read it with. */
export async function chain(host) { const d = await deployment(host); return { dep: d, pub }; }

let cache = { at: 0, host: '', data: null };
/** Everything public about the exchange in one object. Cached for a few seconds. */
export async function snapshot(host) {
  if (cache.data && cache.host === host && Date.now() - cache.at < 12_000) return cache.data;
  const d = await deployment(host);
  const rd = (address, abi, functionName) => () => pub.readContract({ address, abi, functionName });
  const [list, value, cash, depth, volume, trades, traders, tickets] = await gentle([
    rd(d.exchange, exAbi, 'markets'), rd(d.exchange, exAbi, 'vaultValue'), rd(d.exchange, exAbi, 'cash'), rd(d.exchange, exAbi, 'depth'),
    rd(d.exchange, exAbi, 'totalVolume'), rd(d.exchange, exAbi, 'trades'), rd(d.exchange, exAbi, 'traders'), rd(d.parlay, parlayAbi, 'ticketCount'),
  ]);
  const now = Math.floor(Date.now() / 1000);
  const open = list.filter((m) => !m.settled && now < Number(m.closeTime)).map((m) => m.id);
  const live = await signedPrices(host, open).catch(() => ({ ids: [], px: [] }));
  const px = new Map(live.ids.map((id, i) => [id, P(live.px[i])]));
  const markets = list.map((m) => {
    const closeTime = Number(m.closeTime), isOpen = !m.settled && now < closeTime, yes = px.get(m.id);
    return {
      id: m.id,
      question: m.question,
      category: category(m.question),
      status: m.settled ? 'settled' : !isOpen ? 'closed' : yes == null ? 'paused' : 'open',
      closes: new Date(closeTime * 1000).toISOString(),
      yes: isOpen && yes != null ? +yes.toFixed(4) : null,
      no: isOpen && yes != null ? +(1 - yes).toFixed(4) : null,
      result: m.settled ? P(m.fraction) : null,
      volumeUsdc: U(m.volume),
    };
  }).sort((a, b) => (a.closes < b.closes ? -1 : 1));
  const data = {
    chainId: d.chainId,
    contracts: { exchange: d.exchange, priceFeed: d.feed, parlay: d.parlay, usdc: d.usdc },
    updatedAt: new Date().toISOString(),
    rules: { feePercent: 2, maxDistanceFromHip4: 0.03, signedPriceLifetimeSeconds: 45, sharePaysUsdc: 1 },
    vault: { valueUsdc: U(value), freeUsdc: U(cash), maxSharesPerTrade: U(depth) },
    stats: { volumeUsdc: U(volume), trades: Number(trades), parlaysOpened: Number(tickets), marketsOpen: markets.filter((m) => m.status === 'open').length, marketsListed: markets.length },
    markets,
    notes: ['A market shown as "paused" has no usable HIP-4 price right now and cannot be traded until it has one.', 'Prices are Hyperliquid HIP-4 order-book mids, signed by the Diogenes price signer.'],
  };
  cache = { at: Date.now(), host, data };
  return data;
}

function parse(q) {
  const id = Number(q.id), side = String(q.side || '').toLowerCase(), action = String(q.action || 'buy').toLowerCase(), shares = Number(q.shares);
  if (!Number.isInteger(id) || id <= 0) throw err(400, 'id: the market number, for example 1480.');
  if (side !== 'yes' && side !== 'no') throw err(400, 'side: yes or no.');
  if (action !== 'buy' && action !== 'sell') throw err(400, 'action: buy or sell.');
  if (!(shares > 0) || shares > 1e9) throw err(400, 'shares: how many shares, for example 5.');
  return { id, yes: side === 'yes', side, action, shares, n: parseUnits(shares.toFixed(6), 6) };
}

/** What a trade would cost or return right now, fee included, computed by the contract itself at the signed price. */
export async function quote(host, q, withTx = false) {
  const t = parse(q), d = await deployment(host);
  const S = await snapshot(host), m = S.markets.find((x) => x.id === t.id);
  if (!m) throw err(404, 'No such market on Diogenes.');
  if (m.status !== 'open') throw err(409, `This market is ${m.status}: it cannot be traded right now.`);
  const prices = await signedPrices(host, [t.id]);
  if (!prices.ids.includes(t.id)) throw err(409, 'No usable HIP-4 price for this market right now.');
  const priced = (call) => encodeFunctionData({ abi: exAbi, functionName: 'withPrices', args: [prices.ids, prices.px, prices.observedAt, prices.sigs, call] });
  const fn = t.action === 'buy' ? 'quoteBuy' : 'quoteSell';
  const inner = encodeFunctionData({ abi: exAbi, functionName: fn, args: [t.id, t.yes, t.n] });
  let amount, fee;
  try {
    const { data } = await pub.call({ to: d.exchange, data: priced(inner) });
    const raw = decodeFunctionResult({ abi: exAbi, functionName: 'withPrices', data });
    [amount, fee] = decodeFunctionResult({ abi: exAbi, functionName: fn, data: raw });
    if (t.action === 'buy') amount += fee; // quoteBuy gives the cost before the fee; the buyer pays both. quoteSell is already net.
  } catch (e) {
    const tooBig = /BandExceeded|0x8716c217/.test(String(e?.message || e));
    throw err(409, tooBig ? `Too large for the vault right now. The most one trade can take is about ${S.vault.maxSharesPerTrade} shares per market.` : 'The contract refused this trade at the current price.');
  }
  const out = {
    market: { id: m.id, question: m.question, closes: m.closes },
    action: t.action, side: t.side, shares: t.shares,
    hip4Price: t.yes ? m.yes : m.no,
    [t.action === 'buy' ? 'costUsdc' : 'proceedsUsdc']: U(amount),
    feeUsdc: U(fee),
    pricePerShare: +(U(amount) / t.shares).toFixed(4),
    ...(t.action === 'buy' ? { paysIfRightUsdc: t.shares } : {}),
    quotedAt: new Date().toISOString(),
  };
  if (!withTx) return out;
  const slip = Math.min(10, Math.max(0, Number(q.slippage ?? 1))); // percent
  const bound = t.action === 'buy' ? (amount * BigInt(Math.round((100 + slip) * 100))) / 10000n : (amount * BigInt(Math.round((100 - slip) * 100))) / 10000n;
  const call = encodeFunctionData({ abi: exAbi, functionName: t.action, args: [t.id, t.yes, t.n, bound] });
  out.transactions = [
    ...(t.action === 'buy' ? [{ step: 'approve', why: 'Lets the exchange take the USDC for this trade. Skip it if the wallet already approved enough.', chainId: d.chainId, to: d.usdc, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [d.exchange, bound] }), value: '0' }] : []),
    { step: t.action, why: `${t.action === 'buy' ? 'Buys' : 'Sells'} ${t.shares} ${t.side.toUpperCase()} shares, ${t.action === 'buy' ? 'paying at most' : 'receiving at least'} ${U(bound)} USDC.`, chainId: d.chainId, to: d.exchange, data: priced(call), value: '0' },
  ];
  out.expiresAt = new Date((Number(prices.observedAt) + 45) * 1000).toISOString();
  out.warning = 'Unsigned transactions. They carry a signed price that expires 45 seconds after it was read: send them at once, or ask again. Diogenes never holds your keys.';
  return out;
}

export const reply = (res, code, body, cacheHeader = 'no-store') => {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type, mcp-protocol-version, mcp-session-id, authorization');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('cache-control', cacheHeader);
  res.end(body == null ? '' : JSON.stringify(body));
};
export const query = (req) => Object.fromEntries(new URL(req.url, 'http://x').searchParams);
export const hostOf = (req) => req.headers['x-forwarded-host'] || req.headers.host;
