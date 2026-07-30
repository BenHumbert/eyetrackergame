/**
 * WCAG contrast checker for the accessibility proposal. Deterministic ground
 * truth (not LLM estimation). Run: node dev/contrast.mjs
 * Thresholds: AA text 4.5:1, AA large/UI-component 3:1, AAA 7:1.
 */
const hex = (h) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = (h) => { const [r, g, b] = hex(h); return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); };
const ratio = (a, b) => { const L1 = lum(a), L2 = lum(b); const hi = Math.max(L1, L2), lo = Math.min(L1, L2); return (hi + 0.05) / (lo + 0.05); };
const tag = (r) => `${r.toFixed(2)}:1 ${r >= 7 ? 'AAA' : r >= 4.5 ? 'AA' : r >= 3 ? 'AA-large/UI' : 'FAIL'}`;

const bgs = { bg: '#10122a', card: '#1d2147', card2: '#252a55' };
const tol = { Indigo: '#332288', Green: '#117733', Teal: '#44AA99', Cyan: '#88CCEE', Sand: '#DDCC77', Rose: '#CC6677', Purple: '#AA4499', Wine: '#882255' };
const current = { ink: '#f2f3ff', muted: '#a6abd8', good: '#2fd27b', warn: '#ffb020', bad: '#ff5d6c', accent: '#7c5cff', accent2: '#4dd2ff' };

console.log('=== CURRENT colors vs backgrounds (find failures) ===');
for (const [name, c] of Object.entries(current)) {
  console.log(`${name.padEnd(8)} ${c}  | bg ${tag(ratio(c, bgs.bg)).padEnd(18)}  card ${tag(ratio(c, bgs.card)).padEnd(18)}  card2 ${tag(ratio(c, bgs.card2))}`);
}

console.log('\n=== TOL palette as FOREGROUND (text/icon/line) on dark backgrounds ===');
for (const [name, c] of Object.entries(tol)) {
  console.log(`${name.padEnd(7)} ${c}  | bg ${tag(ratio(c, bgs.bg)).padEnd(18)}  card ${tag(ratio(c, bgs.card)).padEnd(18)}  card2 ${tag(ratio(c, bgs.card2))}`);
}

console.log('\n=== TOL palette as FILL: text color to put ON each fill (white vs black) ===');
for (const [name, c] of Object.entries(tol)) {
  const w = ratio(c, '#ffffff'), k = ratio(c, '#10122a');
  console.log(`${name.padEnd(7)} ${c}  | white-text ${tag(w).padEnd(18)}  dark-text(#10122a) ${tag(k)}`);
}
