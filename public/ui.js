// Pieces shared by solo play (app.js) and ranked duels (ranked.js): the picker,
// the hex entry, swatch painting and the round feedback text.

import { Color } from './color.js';

export const $ = (id) => document.getElementById(id);

export const MODES = {
  match: {
    label: 'Match',
    help: 'Recreate the color on the left with the picker.',
  },
  hex2color: {
    label: 'Hex → Color',
    help: 'Read the hex code, then pick the color you think it is.',
  },
  color2hex: {
    label: 'Color → Hex',
    help: 'Look at the color and type its hex code.',
  },
};

export const fmtPct = (p) => `${p.toFixed(1)}%`;

export function verdictFor(pct) {
  if (pct >= 98) return 'Pixel perfect. Are you secretly a monitor?';
  if (pct >= 93) return 'Practically indistinguishable.';
  if (pct >= 85) return 'Very close. Most people couldn’t tell.';
  if (pct >= 70) return 'Close-ish. Same family, different cousin.';
  if (pct >= 50) return 'Right neighborhood, wrong house.';
  if (pct >= 30) return 'Hmm. Different postcode.';
  return 'Were we looking at the same color?';
}

// Human-readable nudges about what was off.
export function hintsFor(target, guess, mode) {
  const hints = [];

  if (mode === 'color2hex') {
    const t = Color.hexToRgb(target);
    const g = Color.hexToRgb(guess);
    ['Red', 'Green', 'Blue'].forEach((name, i) => {
      const d = g[i] - t[i];
      if (Math.abs(d) >= 12) {
        const hex = (n) => n.toString(16).padStart(2, '0');
        hints.push(`${name}: you said ${hex(g[i])}, it was ${hex(t[i])} (${d > 0 ? 'too high' : 'too low'})`);
      }
    });
    return hints.length ? hints : ['Every channel within a hair. Impressive.'];
  }

  const t = Color.hexToHsl(target);
  const g = Color.hexToHsl(guess);

  if (t.s > 12 && g.s > 12) {
    const dh = ((g.h - t.h + 540) % 360) - 180;
    if (Math.abs(dh) > 60) {
      hints.push(`Wrong hue family: yours is ${Color.hueName(g.h)}, the target is ${Color.hueName(t.h)}`);
    } else if (Math.abs(dh) >= 4) {
      hints.push(`Hue off by ${Math.round(Math.abs(dh))}°, yours leans ${Color.hueName(t.h + Math.sign(dh) * 40)}`);
    }
  }

  const dl = g.l - t.l;
  if (Math.abs(dl) >= 3) hints.push(`${Math.round(Math.abs(dl))}% too ${dl > 0 ? 'light' : 'dark'}`);

  const ds = g.s - t.s;
  if (Math.abs(ds) >= 6 && t.l > 6 && t.l < 94) {
    hints.push(`${Math.round(Math.abs(ds))}% too ${ds > 0 ? 'vivid' : 'muted'}`);
  }

  return hints.length ? hints : ['Hue, saturation and lightness all spot on.'];
}

export function listItems(texts) {
  return texts.map((text) => {
    const li = document.createElement('li');
    li.textContent = text;
    return li;
  });
}

export function paintSwatch(el, hex) {
  el.style.backgroundColor = hex || '';
  el.style.color = hex ? Color.inkFor(hex) : '';
}

// Grows the score meter from 0 so the change is visible.
export function fillMeter(el, pct) {
  el.style.width = '0';
  requestAnimationFrame(() => requestAnimationFrame(() => {
    el.style.width = `${pct}%`;
  }));
}

/* ---------- Saturation/value picker ---------- */

const sv = $('sv');
const svCanvas = $('svCanvas');
const svHandle = $('svHandle');
const hue = $('hue');
const svCtx = svCanvas.getContext('2d');

export const picker = {
  h: 0,
  s: 0.5,
  v: 0.6,
  enabled: true,
  onChange() {},

  get hex() {
    return Color.hsvToHex(this.h, this.s, this.v);
  },

  reset() {
    this.h = Math.floor(Math.random() * 360);
    this.s = 0.5;
    this.v = 0.6;
    hue.value = this.h;
    drawSV();
    placeHandle();
  },

  focus() {
    sv.focus({ preventScroll: true });
  },
};

function drawSV() {
  const { width: w, height: h } = svCanvas;
  if (!w || !h) return;
  svCtx.fillStyle = `hsl(${picker.h}, 100%, 50%)`;
  svCtx.fillRect(0, 0, w, h);
  const white = svCtx.createLinearGradient(0, 0, w, 0);
  white.addColorStop(0, '#fff');
  white.addColorStop(1, 'rgba(255,255,255,0)');
  svCtx.fillStyle = white;
  svCtx.fillRect(0, 0, w, h);
  const black = svCtx.createLinearGradient(0, 0, 0, h);
  black.addColorStop(0, 'rgba(0,0,0,0)');
  black.addColorStop(1, '#000');
  svCtx.fillStyle = black;
  svCtx.fillRect(0, 0, w, h);
}

function resizeSV() {
  const dpr = window.devicePixelRatio || 1;
  svCanvas.width = Math.round(sv.clientWidth * dpr);
  svCanvas.height = Math.round(sv.clientHeight * dpr);
  drawSV();
}

function placeHandle() {
  svHandle.style.left = `${picker.s * 100}%`;
  svHandle.style.top = `${(1 - picker.v) * 100}%`;
  svHandle.style.background = picker.hex;
  sv.setAttribute('aria-valuetext', `Saturation ${Math.round(picker.s * 100)}%, brightness ${Math.round(picker.v * 100)}%`);
}

function onPickerChange() {
  placeHandle();
  picker.onChange();
}

function setSVFromPointer(e) {
  const rect = sv.getBoundingClientRect();
  const clamp = (n) => Math.min(1, Math.max(0, n));
  picker.s = clamp((e.clientX - rect.left) / rect.width);
  picker.v = clamp(1 - (e.clientY - rect.top) / rect.height);
  onPickerChange();
}

sv.addEventListener('pointerdown', (e) => {
  if (!picker.enabled) return;
  sv.setPointerCapture(e.pointerId);
  sv.focus({ preventScroll: true });
  setSVFromPointer(e);
});

sv.addEventListener('pointermove', (e) => {
  if (sv.hasPointerCapture(e.pointerId)) setSVFromPointer(e);
});

sv.addEventListener('keydown', (e) => {
  const step = e.shiftKey ? 0.05 : 0.01;
  const moves = {
    ArrowLeft: ['s', -step], ArrowRight: ['s', step],
    ArrowDown: ['v', -step], ArrowUp: ['v', step],
  };
  const move = moves[e.key];
  if (!move || !picker.enabled) return;
  e.preventDefault();
  picker[move[0]] = Math.min(1, Math.max(0, picker[move[0]] + move[1]));
  onPickerChange();
});

hue.addEventListener('input', () => {
  picker.h = Number(hue.value);
  drawSV();
  onPickerChange();
});

new ResizeObserver(resizeSV).observe(sv);

/* ---------- Hex entry ---------- */

const hexField = $('hexField');
const hexInput = $('hexInput');
const hexError = $('hexError');

export const hexEntry = {
  clear() {
    hexInput.value = '';
    hexError.textContent = '';
    hexField.classList.remove('invalid');
  },

  // The typed color, or null. Unless quiet, an invalid entry shakes and explains.
  read({ quiet = false } = {}) {
    const hex = Color.parseHex(hexInput.value);
    if (!hex && !quiet) {
      hexField.classList.remove('invalid');
      void hexField.offsetWidth; // restart the shake animation
      hexField.classList.add('invalid');
      hexError.textContent = 'Enter 3 or 6 hex digits, like f80 or ff8800.';
      hexInput.focus();
    }
    return hex;
  },

  focus() {
    hexInput.focus({ preventScroll: true });
  },
};

hexInput.addEventListener('input', () => {
  hexError.textContent = '';
  hexField.classList.remove('invalid');
});
