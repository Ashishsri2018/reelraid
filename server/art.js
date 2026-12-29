import { hashStr, xmlEscape } from './util.js';

const PALETTES = [
  { a: '#140b1c', b: '#5b1d4f', c: '#ff4d6d', accent: '#ffb020' },
  { a: '#06131a', b: '#0e3f4a', c: '#34d1bf', accent: '#ffd166' },
  { a: '#1a0d05', b: '#6b2a12', c: '#ff7a2f', accent: '#ffe08a' },
  { a: '#0a1026', b: '#1d2f7a', c: '#5b8cff', accent: '#ff8fa3' },
  { a: '#0d1408', b: '#2c4a1a', c: '#a3d65c', accent: '#fff3b0' },
  { a: '#1c0b10', b: '#7d1626', c: '#ff3d3d', accent: '#ffd6a5' },
  { a: '#101018', b: '#2f2a55', c: '#8a6cff', accent: '#5ce1e6' },
  { a: '#151007', b: '#513b10', c: '#e0a526', accent: '#f4f1de' },
];

function wrapTitle(text, maxChars) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length > maxChars && line) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, 4);
}

// Lightweight static grain texture: a handful of dots in a repeating pattern
// rasterizes cheaply, unlike a full-canvas feTurbulence SVG filter (which made
// every generated poster/backdrop expensive to decode/paint on the client).
function grainPattern(id) {
  return `
  <pattern id="${id}" width="14" height="14" patternUnits="userSpaceOnUse">
    <circle cx="2" cy="3" r="0.7" fill="#ffffff"/>
    <circle cx="9" cy="6" r="0.6" fill="#ffffff"/>
    <circle cx="5" cy="11" r="0.5" fill="#ffffff"/>
    <circle cx="12" cy="12" r="0.4" fill="#ffffff"/>
  </pattern>`;
}

const FONT = `'Inter','Segoe UI',Roboto,Helvetica,Arial,sans-serif`;

export function posterSvg({ title, year, type, tagline, rating }) {
  const palette = PALETTES[hashStr(title) % PALETTES.length];
  const lines = wrapTitle(title, 13);
  const longest = Math.max(...lines.map((l) => l.length), 1);
  const fontSize = Math.max(34, Math.min(66, Math.floor(540 / Math.max(longest * 0.62, 1))));
  const lineHeight = Math.round(fontSize * 1.08);
  const baseY = 800 - (lines.length - 1) * lineHeight;
  const titleTspans = lines
    .map(
      (line, i) =>
        `<tspan x="48" y="${baseY + i * lineHeight}">${xmlEscape(line)}</tspan>`,
    )
    .join('');
  const kindLabel = type === 'series' ? 'SERIES' : 'FILM';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900" role="img" aria-label="${xmlEscape(title)} poster">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${palette.a}"/>
      <stop offset="0.55" stop-color="${palette.b}"/>
      <stop offset="1" stop-color="${palette.c}"/>
    </linearGradient>
    <radialGradient id="glow" cx="78%" cy="20%" r="65%">
      <stop offset="0" stop-color="${palette.accent}" stop-opacity="0.85"/>
      <stop offset="0.45" stop-color="${palette.c}" stop-opacity="0.35"/>
      <stop offset="1" stop-color="${palette.a}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0.45" stop-color="${palette.a}" stop-opacity="0"/>
      <stop offset="1" stop-color="#05060a" stop-opacity="0.92"/>
    </linearGradient>
    ${grainPattern('grain')}
  </defs>
  <rect width="600" height="900" fill="url(#bg)"/>
  <rect width="600" height="900" fill="url(#glow)"/>
  <g opacity="0.92">
    <circle cx="470" cy="210" r="168" fill="${palette.accent}" opacity="0.22"/>
    <circle cx="470" cy="210" r="110" fill="${palette.accent}" opacity="0.35"/>
    <circle cx="470" cy="210" r="52" fill="${palette.a}" opacity="0.55"/>
    <path d="M -40 520 L 640 180 L 640 260 L -40 610 Z" fill="${palette.c}" opacity="0.28"/>
    <path d="M -40 600 L 640 260 L 640 286 L -40 628 Z" fill="#ffffff" opacity="0.10"/>
    <rect x="48" y="70" width="118" height="34" rx="17" fill="#05060a" opacity="0.45"/>
  </g>
  <g font-family="${FONT}" fill="#ffffff">
    <text x="107" y="92" text-anchor="middle" font-size="14" font-weight="800" letter-spacing="2.2" opacity="0.92">REELRAID</text>
    <g transform="translate(48 122)">
      <text font-size="13" font-weight="700" letter-spacing="2.6" fill="${palette.accent}" opacity="0.95">${xmlEscape(kindLabel)}${year ? ` · ${xmlEscape(year)}` : ''}</text>
    </g>
  </g>
  <g opacity="0.09">
    <rect width="600" height="900" fill="url(#grain)"/>
  </g>
  <rect y="470" width="600" height="430" fill="url(#fade)"/>
  <g font-family="${FONT}" font-size="${fontSize}" font-weight="850" fill="#ffffff" letter-spacing="-1.2">
    ${titleTspans}
  </g>
  <g font-family="${FONT}" transform="translate(48 ${Math.min(846, baseY + lines.length * lineHeight + 4)})">
    <rect x="0" y="-18" width="34" height="4" rx="2" fill="${palette.accent}"/>
    <text x="0" y="14" font-size="16" font-weight="600" fill="#ffffff" opacity="0.72">${rating ? `★ ${Number(rating).toFixed(1)}` : 'Reelraid'}</text>
  </g>
</svg>`;
}

export function backdropSvg({ title, year, type, tagline }) {
  const palette = PALETTES[(hashStr(title) + 3) % PALETTES.length];
  const lines = wrapTitle(title, 26).slice(0, 2);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720" role="img" aria-label="${xmlEscape(title)} backdrop">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${palette.a}"/>
      <stop offset="0.6" stop-color="${palette.b}"/>
      <stop offset="1" stop-color="${palette.c}"/>
    </linearGradient>
    <radialGradient id="glow" cx="72%" cy="34%" r="60%">
      <stop offset="0" stop-color="${palette.accent}" stop-opacity="0.8"/>
      <stop offset="0.5" stop-color="${palette.c}" stop-opacity="0.32"/>
      <stop offset="1" stop-color="${palette.a}" stop-opacity="0"/>
    </radialGradient>
    ${grainPattern('grain')}
  </defs>
  <rect width="1280" height="720" fill="url(#bg)"/>
  <rect width="1280" height="720" fill="url(#glow)"/>
  <g opacity="0.9">
    <circle cx="930" cy="270" r="250" fill="none" stroke="${palette.accent}" stroke-width="2" opacity="0.35"/>
    <circle cx="930" cy="270" r="185" fill="none" stroke="${palette.accent}" stroke-width="2" opacity="0.45"/>
    <circle cx="930" cy="270" r="120" fill="${palette.accent}" opacity="0.18"/>
    <circle cx="930" cy="270" r="44" fill="${palette.accent}" opacity="0.65"/>
    <path d="M 380 760 L 1320 220 L 1320 300 L 380 840 Z" fill="${palette.c}" opacity="0.3"/>
    <path d="M 300 720 L 1320 120 L 1320 146 L 300 746 Z" fill="#ffffff" opacity="0.08"/>
    <rect x="120" y="96" width="128" height="36" rx="18" fill="#05060a" opacity="0.4"/>
    <text x="184" y="120" text-anchor="middle" font-family="${FONT}" font-size="14" font-weight="800" letter-spacing="2.4" fill="#ffffff" opacity="0.92">REELRAID</text>
  </g>
  <g opacity="0.08"><rect width="1280" height="720" fill="url(#grain)"/></g>
  <g font-family="${FONT}" font-size="74" font-weight="850" fill="#ffffff" letter-spacing="-1.5" opacity="0.92">
    ${lines.map((l, i) => `<tspan x="88" y="${548 + i * 80}">${xmlEscape(l)}</tspan>`).join('')}
  </g>
  <text x="90" y="${lines.length > 1 ? 548 + lines.length * 80 + 8 : 610}" font-family="${FONT}" font-size="20" font-weight="600" fill="${palette.accent}" letter-spacing="2" opacity="0.9">${xmlEscape((type === 'series' ? 'SERIES' : 'FILM') + (year ? ` · ${year}` : ''))}</text>
</svg>`;
}
