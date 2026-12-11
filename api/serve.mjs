// Local server for the API, for tests: node serve.mjs 8790  (expects deployment.json and /api/prices on the same host, or HOST_AS)
import http from 'node:http';
import markets from './markets.mjs';
import quote from './quote.mjs';
import mcp from './mcp.mjs';
import leaderboard from './leaderboard.mjs';
import share from './share.mjs';
const routes = { '/api/markets': markets, '/api/quote': quote, '/api/mcp': mcp, '/api/leaderboard': leaderboard, '/api/share': share } // /api/card embeds fonts and wasm: run it from the bundle build.sh makes;
http.createServer((req, res) => {
  if (process.env.HOST_AS) req.headers['x-forwarded-host'] = process.env.HOST_AS;
  const h = routes[new URL(req.url, 'http://x').pathname];
  h ? h(req, res) : (res.statusCode = 404, res.end('not found'));
}).listen(Number(process.argv[2] || 8790));
