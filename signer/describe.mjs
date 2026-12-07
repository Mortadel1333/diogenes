// Turns Hyperliquid's HIP-4 metadata into a readable question and a close time.
// Used by the signer (which signs the result) and by the admin tool (to list outcomes).
const kv = (d) => Object.fromEntries((d || '').split('|').map((p) => { const i = p.indexOf(':'); return [p.slice(0, i), p.slice(i + 1)]; }));
const ts = (s) => { const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(s || ''); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000 : 0; };
const clean = (s) => (s || '').replace(/^template:/, '');
const SKIP = new Set(['class', 'expiry', 'period', 'resolutionDeadline', 'scheduledStart', 'officialSource', 'countedPlay', 'contestType', 'competition', 'season', 'sport', 'stage', 'time', 'seconds']);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n) => String(n).padStart(2, '0');
const when = (t) => { const d = new Date(t * 1000); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC`; };
// A price market is closed here one hour before Hyperliquid's own expiry: in the last hour the
// price moves too fast for a mirror to follow safely.
const EARLY = 3600;
const money = (v) => '$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: 6 });

/** @returns {{kind:string,q:string,close:number}|null} null when the outcome cannot be named */
export function describe(o, meta) {
  const d = kv(o.description), name = clean(o.name);
  if (d.class === 'priceBinary') { const t = ts(d.expiry); return t && d.underlying ? { kind: 'price', q: `${d.underlying} above ${money(d.targetPrice)} on ${when(t)}`, close: t - EARLY } : null; }
  if (d.threshold && (d.perp || d.priceDescription)) { const t = ts(d.time), sym = (d.perp || '').split(':').pop(); return t && sym ? { kind: 'price', q: `${sym} above ${money(d.threshold)} on ${when(t)}`, close: t - EARLY } : null; }
  const qn = (meta.questions || []).find((q) => (q.namedOutcomes || []).includes(o.outcome));
  if (!qn) return null;
  const qd = kv(qn.description), close = ts(qd.scheduledStart) || ts(qd.resolutionDeadline) || ts(d.resolutionDeadline);
  if (!close) return null;
  if (qd.participantA && qd.participantB) {
    const match = `${qd.participantA} vs ${qd.participantB}`;
    if (/draw/i.test(name)) return { kind: 'match', q: `${match}: draw`, close };
    // Hyperliquid names the side in the outcome itself ("participant:Aston Villa"); the template's
    // trailing digit is the same for both sides, so it says nothing about which one this is.
    if (d.participant) return d.participant === qd.participantA || d.participant === qd.participantB ? { kind: 'match', q: `${match}: ${d.participant} wins`, close } : null;
    if (/(participant)?1$|A$/i.test(name) || /home/i.test(name)) return { kind: 'match', q: `${match}: ${qd.participantA} wins`, close };
    if (/(participant)?2$|B$/i.test(name) || /away/i.test(name)) return { kind: 'match', q: `${match}: ${qd.participantB} wins`, close };
  }
  const pick = d.participant || d.team || d.name || d.selection || d.winner || Object.entries(d).filter(([k, v]) => k && v && !SKIP.has(k) && !/^\d{8}-\d{4}$/.test(v)).map(([, v]) => v)[0] || (!/^[a-z]+[A-Z]/.test(name) && name);
  if (!pick) return null;
  const what = [qd.competition, qd.season].filter(Boolean).join(' ') || 'Winner';
  return { kind: 'pick', q: `${what}${/winner/i.test(what) ? '' : ' winner'}: ${pick}`, close };
}
