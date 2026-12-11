// Local stand-in for Hyperliquid's info API, for tests only.
import { createServer } from 'node:http';
const now = new Date(Date.now() + 86400e3 * 20);
const d = (t) => t.toISOString().slice(0, 10).replace(/-/g, '') + '-0600';
export const state = {
  mids: { 1480: 0.2022, 1483: 0.1726, 11493: 0.251, 58044: 0.42, 53191: 0.2031 },
  settled: {},
};
const meta = {
  outcomes: [
    { outcome: 58044, name: 'Recurring', description: `class:priceBinary|underlying:BTC|expiry:${d(now)}|targetPrice:50000|period:1d`, sideSpecs: [{ name: 'Yes' }, { name: 'No' }], quoteToken: 'USDC' },
    { outcome: 1480, name: 'Barcelona', description: '', sideSpecs: [{ name: 'Yes' }, { name: 'No' }] },
    { outcome: 1483, name: 'Real Madrid', description: '', sideSpecs: [{ name: 'Yes' }, { name: 'No' }] },
    { outcome: 11493, name: 'San Antonio Spurs', description: '', sideSpecs: [{ name: 'Yes' }, { name: 'No' }] },
    { outcome: 53191, name: 'Patriots', description: '', sideSpecs: [{ name: 'Yes' }, { name: 'No' }] },
  ],
  questions: [
    { question: 1, name: 'template:winner', description: `competition:UEFA Champions League winner|season:2026/27|resolutionDeadline:${d(now)}`, fallbackOutcome: 1479, namedOutcomes: [1480, 1483] },
    { question: 2, name: 'template:winner', description: `competition:NBA winner|season:2026/27|resolutionDeadline:${d(new Date(now.getTime() + 86400e3 * 5))}`, fallbackOutcome: 11491, namedOutcomes: [11493] },
    { question: 3, name: 'template:sportsContestResult', description: `participantA:New England Patriots|participantB:Buffalo Bills|scheduledStart:${d(now)}`, fallbackOutcome: 53190, namedOutcomes: [53191] },
  ],
};
export const server = createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    res.setHeader('content-type', 'application/json'); res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', '*');
    if (req.method === 'OPTIONS') return res.end();
    const q = JSON.parse(b || '{}'); let out = null;
    if (q.type === 'outcomeMeta') out = meta;
    if (q.type === 'l2Book') { const id = Number(q.coin.slice(1)) / 10, m = state.mids[id]; out = m ? { coin: q.coin, levels: [[{ px: (m - 0.002).toFixed(4), sz: '100', n: 1 }], [{ px: (m + 0.002).toFixed(4), sz: '100', n: 1 }]] } : { coin: q.coin, levels: [[], []] }; }
    if (q.type === 'candleSnapshot') { const id = Number(q.req.coin.slice(1)) / 10, mid = state.mids[id], n = 120, step = (q.req.endTime - q.req.startTime) / n; out = mid ? Array.from({ length: n }, (_, i) => ({ t: Math.round(q.req.startTime + i * step), T: Math.round(q.req.startTime + (i + 1) * step) - 1, s: q.req.coin, i: q.req.interval, o: '0', c: (mid + 0.06 * Math.sin(i / 9) * (1 - i / n) + 0.012 * Math.sin(i * 1.7)).toFixed(4), h: '0', l: '0', v: '10', n: 3 })) : []; }
    if (q.type === 'settledOutcome') out = state.settled[q.outcome] != null ? { spec: { outcome: q.outcome }, settleFraction: state.settled[q.outcome], details: '' } : null;
    if (q.type === 'set') { Object.assign(state.mids, q.mids || {}); Object.assign(state.settled, q.settled || {}); out = state; }
    res.end(JSON.stringify(out));
  });
});
if (process.argv[1].endsWith('mock-hl.mjs')) server.listen(8899, () => console.log('mock HL on 8899'));
