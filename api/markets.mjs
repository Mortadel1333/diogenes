// GET /api/markets            every market, the vault and the totals
// GET /api/markets?id=1480    one market
// GET /api/markets?status=open&category=sports
import { snapshot, reply, query, hostOf } from './core.mjs';
export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return reply(res, 204, null);
  if (req.method !== 'GET') return reply(res, 405, { error: 'GET only.' });
  try {
    const q = query(req), S = await snapshot(hostOf(req));
    if (q.id != null) {
      const m = S.markets.find((x) => String(x.id) === String(q.id));
      return m ? reply(res, 200, { ...m, rules: S.rules, maxSharesPerTrade: S.vault.maxSharesPerTrade, updatedAt: S.updatedAt }, 'public, s-maxage=10, max-age=0') : reply(res, 404, { error: 'No such market on Diogenes.' });
    }
    let markets = S.markets;
    if (q.status) markets = markets.filter((m) => m.status === String(q.status).toLowerCase());
    if (q.category) markets = markets.filter((m) => m.category === String(q.category).toLowerCase());
    return reply(res, 200, { ...S, markets }, 'public, s-maxage=10, max-age=0');
  } catch (e) {
    return reply(res, e.code || 502, { error: e.code ? e.message : 'Could not read Elysium right now. Try again in a moment.' });
  }
}
