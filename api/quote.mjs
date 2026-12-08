// GET /api/quote?id=1480&side=yes&shares=5                 what it would cost right now
// GET /api/quote?id=1480&side=yes&shares=5&action=sell     what selling would return
// add &tx=1 (and optionally &slippage=1) to also get the unsigned transactions for a wallet to sign
import { quote, reply, query, hostOf } from './core.mjs';
export default async function handler(req, res) {
  if (req.method === 'OPTIONS') return reply(res, 204, null);
  if (req.method !== 'GET') return reply(res, 405, { error: 'GET only.' });
  try {
    const q = query(req);
    return reply(res, 200, await quote(hostOf(req), q, q.tx === '1' || q.tx === 'true'));
  } catch (e) {
    return reply(res, e.code || 502, { error: e.code ? e.message : 'Could not read Elysium right now. Try again in a moment.' });
  }
}
