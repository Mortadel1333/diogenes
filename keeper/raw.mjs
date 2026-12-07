// Diagnostic only: saves what Hyperliquid's public API says about a few outcomes into ../raw.txt.
// It reads no key and sends no transaction.
import { writeFileSync } from 'node:fs';
const API = 'https://api.hyperliquid.xyz/info';
const hl = (body) => fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
const ids = process.argv.slice(2).map(Number).filter(Number.isInteger);
const want = ids.length ? ids : [59665, 59666, 59667, 60951, 60952, 60953, 58250, 58247, 62160, 58210, 58215, 1480];
const out = [];
const meta = await hl({ type: 'outcomeMeta' });
out.push('KEYS ' + JSON.stringify(Object.keys(meta)));
const has = (o) => want.some((id) => new RegExp(`(^|[^0-9])${id}([^0-9]|$)`).test(JSON.stringify(o)));
for (const [k, v] of Object.entries(meta)) if (Array.isArray(v)) for (const o of v) if (has(o)) out.push(`META ${k} ` + JSON.stringify(o));
for (const id of want) for (const side of [0, 1]) {
  const coin = `#${id * 10 + side}`;
  try {
    const b = await hl({ type: 'l2Book', coin });
    const lv = b && b.levels ? b.levels.map((s) => s.slice(0, 6)) : b;
    out.push(`BOOK ${id} ${coin} ` + JSON.stringify(lv));
  } catch (e) { out.push(`BOOK ${id} ${coin} ERROR ${e.message}`); }
}
writeFileSync(new URL('../raw.txt', import.meta.url), out.join('\n') + '\n');
console.log(`Saved ${out.length} lines to raw.txt`);
