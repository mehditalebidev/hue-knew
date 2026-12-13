// Color conversion and perceptual difference (CIEDE2000).
// Shared by the page and the Worker (which scores ranked guesses), so no DOM here.

export const Color = {
  hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  },

  rgbToHex([r, g, b]) {
    return '#' + [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('');
  },

  // Accepts "abc", "#abc", "a1b2c3", "#a1b2c3". Returns "#rrggbb" or null.
  parseHex(input) {
    let s = input.trim().replace(/^#/, '').toLowerCase();
    if (/^[0-9a-f]{3}$/.test(s)) s = s.replace(/./g, (c) => c + c);
    return /^[0-9a-f]{6}$/.test(s) ? '#' + s : null;
  },

  // h in [0, 360), s and v in [0, 1]
  hsvToHex(h, s, v) {
    const f = (n) => {
      const k = (n + h / 60) % 6;
      return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
    };
    return Color.rgbToHex([f(5), f(3), f(1)]);
  },

  // Returns { h: 0-360, s: 0-100, l: 0-100 }
  hexToHsl(hex) {
    const [r, g, b] = Color.hexToRgb(hex).map((c) => c / 255);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const d = max - min;
    let h = 0;
    let s = 0;
    if (d !== 0) {
      s = d / (1 - Math.abs(2 * l - 1));
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h = (h * 60 + 360) % 360;
    }
    return { h, s: s * 100, l: l * 100 };
  },

  hexToLab(hex) {
    const lin = (c) => {
      c /= 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const [r, g, b] = Color.hexToRgb(hex).map(lin);
    const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
    const y = 0.2126729 * r + 0.7151522 * g + 0.072175 * b;
    const z = (0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883;
    const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
    const fx = f(x);
    const fy = f(y);
    const fz = f(z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  },

  deltaE2000([L1, a1, b1], [L2, a2, b2]) {
    const rad = Math.PI / 180;
    const pow7 = (c) => c ** 7;
    const C1 = Math.hypot(a1, b1);
    const C2 = Math.hypot(a2, b2);
    const Cbar = (C1 + C2) / 2;
    const G = 0.5 * (1 - Math.sqrt(pow7(Cbar) / (pow7(Cbar) + pow7(25))));
    const a1p = (1 + G) * a1;
    const a2p = (1 + G) * a2;
    const C1p = Math.hypot(a1p, b1);
    const C2p = Math.hypot(a2p, b2);
    const hue = (b, a) => {
      if (a === 0 && b === 0) return 0;
      const h = Math.atan2(b, a) / rad;
      return h < 0 ? h + 360 : h;
    };
    const h1p = hue(b1, a1p);
    const h2p = hue(b2, a2p);

    const dLp = L2 - L1;
    const dCp = C2p - C1p;
    let dhp = 0;
    if (C1p * C2p !== 0) {
      dhp = h2p - h1p;
      if (dhp > 180) dhp -= 360;
      else if (dhp < -180) dhp += 360;
    }
    const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * rad) / 2);

    const Lbp = (L1 + L2) / 2;
    const Cbp = (C1p + C2p) / 2;
    let hbp;
    if (C1p * C2p === 0) hbp = h1p + h2p;
    else if (Math.abs(h1p - h2p) <= 180) hbp = (h1p + h2p) / 2;
    else hbp = h1p + h2p < 360 ? (h1p + h2p + 360) / 2 : (h1p + h2p - 360) / 2;

    const T =
      1 -
      0.17 * Math.cos((hbp - 30) * rad) +
      0.24 * Math.cos(2 * hbp * rad) +
      0.32 * Math.cos((3 * hbp + 6) * rad) -
      0.2 * Math.cos((4 * hbp - 63) * rad);
    const dTheta = 30 * Math.exp(-(((hbp - 275) / 25) ** 2));
    const Rc = 2 * Math.sqrt(pow7(Cbp) / (pow7(Cbp) + pow7(25)));
    const Sl = 1 + (0.015 * (Lbp - 50) ** 2) / Math.sqrt(20 + (Lbp - 50) ** 2);
    const Sc = 1 + 0.045 * Cbp;
    const Sh = 1 + 0.015 * Cbp * T;
    const Rt = -Math.sin(2 * dTheta * rad) * Rc;

    return Math.sqrt(
      (dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh)
    );
  },

  difference(hexA, hexB) {
    return Color.deltaE2000(Color.hexToLab(hexA), Color.hexToLab(hexB));
  },

  // Maps ΔE to a 0–100 match percentage. ΔE 1 ≈ 99%, 5 ≈ 85%, 10 ≈ 66%, 20 ≈ 39%.
  matchPercent(dE) {
    return 100 / (1 + (dE / 15) ** 1.6);
  },

  // Black or white text, whichever reads better on the given background.
  inkFor(hex) {
    return Color.hexToLab(hex)[0] > 62 ? '#111114' : '#ffffff';
  },

  // Mostly vivid-to-mid colors, with the occasional near-grey to keep people honest.
  random() {
    const h = Math.random() * 360;
    const s = Math.random() < 0.1 ? Math.random() * 0.12 : 0.15 + Math.random() * 0.85;
    const v = 0.15 + Math.random() * 0.85;
    return Color.hsvToHex(h, s, v);
  },

  // Match percentage for a guess; an exact hit is always 100.
  score(target, guess) {
    return guess === target ? 100 : Color.matchPercent(Color.difference(target, guess));
  },

  hueName(h) {
    h = ((h % 360) + 360) % 360;
    const names = [
      [15, 'red'], [40, 'orange'], [65, 'yellow'], [160, 'green'],
      [195, 'cyan'], [250, 'blue'], [285, 'purple'], [335, 'pink'], [360, 'red'],
    ];
    return names.find(([max]) => h < max)[1];
  },
};
