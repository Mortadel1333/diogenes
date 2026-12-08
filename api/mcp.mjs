// POST /api/mcp   A Model Context Protocol server (stateless, JSON responses) so an AI assistant can read Diogenes
// and prepare trades for its user to sign. It holds no key and sends nothing on-chain.
import { snapshot, quote, reply, hostOf } from './core.mjs';

const INFO = { name: 'diogenes', title: 'Diogenes prediction markets', version: '1.0.0' };
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const id = { type: 'integer', description: 'Market number on Diogenes, as returned by list_markets (for example 1480).' };
const side = { type: 'string', enum: ['yes', 'no'], description: 'Which outcome.' };
const shares = { type: 'number', description: 'How many shares. Each share pays 1 USDC if that outcome happens.' };
const TOOLS = [
  { name: 'list_markets', description: 'List the Yes/No prediction markets on Diogenes (Elysium), each with its question, closing time, status and current Yes and No prices. Prices are probabilities between 0 and 1, taken from Hyperliquid HIP-4 order books.',
    inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['open', 'paused', 'closed', 'settled'], description: 'Only markets in this state. Open means tradable now.' }, category: { type: 'string', enum: ['sports', 'crypto', 'stocks', 'macro', 'other'] }, search: { type: 'string', description: 'Words to look for in the question.' } } } },
  { name: 'get_market', description: 'One Diogenes market in detail: question, status, prices, closing time, and the largest trade the vault can take.', inputSchema: { type: 'object', properties: { id }, required: ['id'] } },
  { name: 'get_quote', description: 'What buying or selling shares would cost or return right now, fee included, computed by the exchange contract at the current signed HIP-4 price. Reads only.',
    inputSchema: { type: 'object', properties: { id, side, shares, action: { type: 'string', enum: ['buy', 'sell'], description: 'Defaults to buy.' } }, required: ['id', 'side', 'shares'] } },
  { name: 'prepare_trade', description: 'Build the unsigned Elysium transactions for a trade, for the user to review and sign in their own wallet. Nothing is sent and no key is involved. The transactions carry a signed price that expires 45 seconds after it was read, so they must be signed and sent at once.',
    inputSchema: { type: 'object', properties: { id, side, shares, action: { type: 'string', enum: ['buy', 'sell'], description: 'Defaults to buy.' }, slippage: { type: 'number', description: 'Most the price may move against the user, in percent. Defaults to 1, at most 10.' } }, required: ['id', 'side', 'shares'] } },
  { name: 'get_vault', description: 'The Diogenes vault, which takes the other side of every trade: its value, its free USDC, the largest trade it can take per market, and the exchange totals.', inputSchema: { type: 'object', properties: {} } },
];

async function call(host, name, a = {}) {
  if (name === 'list_markets') {
    const S = await snapshot(host);
    let m = S.markets;
    if (a.status) m = m.filter((x) => x.status === a.status);
    if (a.category) m = m.filter((x) => x.category === a.category);
    if (a.search) m = m.filter((x) => x.question.toLowerCase().includes(String(a.search).toLowerCase()));
    return { updatedAt: S.updatedAt, count: m.length, maxSharesPerTrade: S.vault.maxSharesPerTrade, markets: m };
  }
  if (name === 'get_market') {
    const S = await snapshot(host), m = S.markets.find((x) => x.id === Number(a.id));
    if (!m) throw Object.assign(new Error('No such market on Diogenes.'), { code: 404 });
    return { ...m, maxSharesPerTrade: S.vault.maxSharesPerTrade, rules: S.rules, app: `https://${host}/app.html#/market/${m.id}` };
  }
  if (name === 'get_quote') return quote(host, a, false);
  if (name === 'prepare_trade') return quote(host, a, true);
  if (name === 'get_vault') { const S = await snapshot(host); return { vault: S.vault, stats: S.stats, rules: S.rules, contracts: S.contracts, chainId: S.chainId, notes: ['The vault can lose money when bettors win.', 'The contracts are not audited.'] }; }
  throw Object.assign(new Error(`Unknown tool: ${name}`), { code: 400 });
}

async function handle(host, m) {
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') {
    const want = m.params?.protocolVersion;
    return ok({ protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[0], capabilities: { tools: {} }, serverInfo: INFO,
      instructions: 'Diogenes: Yes/No prediction markets on Elysium (chain 99901), priced on Hyperliquid HIP-4 and traded in USDC. Use list_markets to browse, get_quote for a price, prepare_trade to build transactions the user signs themselves. This server never holds keys or sends transactions. Prices are probabilities, not advice.' });
  }
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') return ok({ tools: TOOLS });
  if (m.method === 'tools/call') {
    try {
      const out = await call(host, m.params?.name, m.params?.arguments || {});
      return ok({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
    } catch (e) {
      return ok({ content: [{ type: 'text', text: e.code ? e.message : 'Could not read Elysium right now. Try again in a moment.' }], isError: true });
    }
  }
  if (m.id === undefined) return null; // a notification: nothing to answer
  return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } };
}

async function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);
  let s = '';
  for await (const c of req) { s += c; if (s.length > 200_000) throw new Error('too large'); }
  return JSON.parse(s || 'null');
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return reply(res, 204, null);
  if (req.method === 'GET') return reply(res, 405, { error: 'This is an MCP server. Add its URL to an MCP client; it answers JSON-RPC over POST.', tools: TOOLS.map((t) => t.name) });
  if (req.method !== 'POST') return reply(res, 405, { error: 'POST only.' });
  let msg;
  try { msg = await body(req); } catch { return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const host = hostOf(req);
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map((m) => handle(host, m)))).filter(Boolean);
    return out.length ? reply(res, 200, out) : reply(res, 202, null);
  }
  if (!msg || typeof msg !== 'object') return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
  const out = await handle(host, msg);
  return out ? reply(res, 200, out) : reply(res, 202, null);
}
