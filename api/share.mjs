// GET /m/1480  (served by /api/share?id=1480)
// The link to post for a market. Crawlers read the title and the picture from here; people are sent straight to the app.
import { snapshot, query, hostOf } from './core.mjs';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cents = (p) => `${(p * 100).toFixed(1)}¢`;
export default async function handler(req, res) {
  const host = hostOf(req), id = String(query(req).id || '').replace(/\D/g, ''), origin = `${/^(localhost|127\.)/.test(host) ? 'http' : 'https'}://${host}`;
  const app = `/app.html#/m/${id}`;
  let m = null;
  try { m = (await snapshot(host)).markets.find((x) => String(x.id) === id) || null; } catch { /* the app still opens */ }
  const title = m ? m.question : 'Diogenes';
  const desc = !m ? 'Yes or No on real outcomes, priced by Hyperliquid HIP-4, traded on Elysium.'
    : m.status === 'settled' ? `Settled ${m.result >= 0.5 ? 'Yes' : 'No'} on Diogenes.`
    : m.yes != null ? `Yes ${cents(m.yes)}, No ${cents(m.no)}. A winning share pays 1 USDC. Priced by Hyperliquid HIP-4, traded on Elysium.`
    : 'Closed, waiting for the result. Priced by Hyperliquid HIP-4, traded on Elysium.';
  const img = m ? `${origin}/api/card?id=${id}` : `${origin}/og.png`;
  res.statusCode = m || !id ? 200 : 404;
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'public, s-maxage=60, stale-while-revalidate=600, max-age=0');
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} | Diogenes</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${origin}/m/${id}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Diogenes">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${origin}/m/${id}"><meta property="og:image" content="${img}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:site" content="@DiogenesElysium">
<meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${img}">
<meta http-equiv="refresh" content="0;url=${app}">
<script>location.replace(${JSON.stringify(app)})</script>
<style>body{font:18px/1.5 Georgia,serif;background:#dad4c5;color:#241e15;margin:15vh auto;max-width:34em;padding:0 24px}a{color:#2b3cff}</style>
</head><body><h1 style="font-weight:400">${esc(title)}</h1><p>${esc(desc)}</p><p><a href="${app}">Open this market on Diogenes</a></p></body></html>`);
}
