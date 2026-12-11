// GET /api/card?id=1480   the picture X shows when a market link is shared: the question and its Yes/No price, as a PNG
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import wasm from '@resvg/resvg-wasm/index_bg.wasm';
import serif from './fonts/serif.ttf';
import sans5 from './fonts/sans-500.ttf';
import sans7 from './fonts/sans-700.ttf';
import widths from './fonts/serif-widths.json' with { type: 'json' };
import { snapshot, query, hostOf } from './core.mjs';

let ready;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const width = (s, size) => [...s].reduce((n, c) => n + (widths[c] ?? 0.5), 0) * size;
const cents = (p) => `${(p * 100).toFixed(1)}¢`;

// the question, set as large as it fits in at most three lines
function lines(text, max) {
  for (const size of [84, 72, 62, 54, 46]) {
    const out = []; let cur = '';
    for (const w of text.split(/\s+/)) { const t = cur ? `${cur} ${w}` : w; if (width(t, size) <= max || !cur) cur = t; else { out.push(cur); cur = w; } }
    out.push(cur);
    if (out.length <= 3 && out.every((l) => width(l, size) <= max)) return { size, out };
    if (size === 46) { const cut = out.slice(0, 3); if (out.length > 3) cut[2] = cut[2].replace(/\s+\S*$/, '') + '…'; return { size, out: cut }; }
  }
}

export function svg(m) {
  const W = 1200, H = 630, L = 72, R = W - 72;
  const { size, out } = lines(m.question, R - L);
  const y0 = 196, lh = size * 1.06;
  const q = out.map((l, i) => `<text x="${L}" y="${y0 + i * lh}" font-family="DioSerif" font-size="${size}" fill="#241e15" letter-spacing="-0.6">${esc(l)}</text>`).join('');
  const by = 440, bh = 14;
  let state;
  if (m.status === 'settled') {
    const yes = m.result >= 0.5;
    state = `<rect x="${L}" y="${by}" width="${R - L}" height="${bh}" fill="${yes ? '#2b3cff' : '#b5833d'}"/>
      <text x="${L}" y="${by + 66}" font-family="DioSans700" font-size="44" fill="${yes ? '#2b3cff' : '#8a6229'}" letter-spacing="-1">Settled ${yes ? 'Yes' : 'No'}</text>`;
  } else if (m.yes == null) {
    state = `<rect x="${L}" y="${by}" width="${R - L}" height="${bh}" fill="#241e15" opacity="0.16"/>
      <text x="${L}" y="${by + 66}" font-family="DioSans700" font-size="44" fill="#6c6250" letter-spacing="-1">${m.status === 'closed' ? 'Closed, waiting for the result' : 'Paused'}</text>`;
  } else {
    const split = L + Math.max(0.02, Math.min(0.98, m.yes)) * (R - L);
    state = `<rect x="${L}" y="${by}" width="${split - L}" height="${bh}" fill="#2b3cff"/><rect x="${split}" y="${by}" width="${R - split}" height="${bh}" fill="#b5833d"/>
      <text x="${L}" y="${by + 66}" font-family="DioSans700" font-size="44" fill="#2b3cff" letter-spacing="-1">Yes ${cents(m.yes)}</text>
      <text x="${R}" y="${by + 66}" text-anchor="end" font-family="DioSans700" font-size="44" fill="#8a6229" letter-spacing="-1">No ${cents(m.no)}</text>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <rect width="${W}" height="${H}" fill="#dad4c5"/>
    <rect x="${L}" y="64" width="34" height="34" fill="#2b3cff"/>
    <text x="${L + 48}" y="92" font-family="DioSans700" font-size="32" fill="#241e15" letter-spacing="-0.8">Diogenes</text>
    <text x="${R}" y="92" text-anchor="end" font-family="DioSans500" font-size="24" fill="#6c6250">HIP-4 outcome #${m.id}</text>
    ${q}${state}
    <line x1="${L}" x2="${R}" y1="548" y2="548" stroke="#241e15" stroke-opacity="0.18"/>
    <text x="${L}" y="588" font-family="DioSans500" font-size="24" fill="#6c6250">A winning share pays 1 USDC. Priced by Hyperliquid, traded on Elysium.</text>
    <text x="${R}" y="588" text-anchor="end" font-family="DioSans700" font-size="24" fill="#241e15">diogenes.fun</text>
  </svg>`;
}

export async function png(m) {
  await (ready ||= initWasm(wasm));
  const r = new Resvg(svg(m), { font: { fontBuffers: [serif, sans5, sans7], loadSystemFonts: false, defaultFontFamily: 'DioSans500' } });
  return Buffer.from(r.render().asPng());
}

export default async function handler(req, res) {
  try {
    const S = await snapshot(hostOf(req)), m = S.markets.find((x) => String(x.id) === String(query(req).id));
    if (!m) { res.statusCode = 404; return res.end('No such market on Diogenes.'); }
    const b = await png(m);
    res.statusCode = 200; res.setHeader('content-type', 'image/png'); res.setHeader('cache-control', 'public, s-maxage=120, stale-while-revalidate=3600, max-age=60');
    res.end(b);
  } catch { res.statusCode = 502; res.end('Could not draw this market right now.'); }
}
