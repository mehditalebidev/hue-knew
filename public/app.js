import { Color } from './color.js';
import { $, MODES, fmtPct, verdictFor, hintsFor, listItems, paintSwatch, fillMeter, picker, hexEntry } from './ui.js';
import { Ranked } from './ranked.js';

const ROUNDS = 5;

const els = {
  tabs: document.querySelectorAll('.modes button'),
  modeHelp: $('modeHelp'),
  status: $('status'),
  roundLabel: $('roundLabel'),
  avgLabel: $('avgLabel'),
  bestLabel: $('bestLabel'),
  stage: $('stage'),
  targetSwatch: $('targetSwatch'),
  targetHex: $('targetHex'),
  guessSwatch: $('guessSwatch'),
  guessHex: $('guessHex'),
  guessUnknown: $('guessUnknown'),
  controls: $('controls'),
  picker: $('picker'),
  hexEntry: $('hexEntry'),
  submitBtn: $('submitBtn'),
  result: $('result'),
  scoreValue: $('scoreValue'),
  scoreMeter: $('scoreMeter'),
  verdict: $('verdict'),
  hints: $('hints'),
  delta: $('delta'),
  nextBtn: $('nextBtn'),
  summary: $('summary'),
  summaryMode: $('summaryMode'),
  summaryScore: $('summaryScore'),
  summaryVerdict: $('summaryVerdict'),
  roundList: $('roundList'),
  againBtn: $('againBtn'),
  shareBtn: $('shareBtn'),
};

const state = {
  view: 'solo', // 'solo' | 'ranked'
  mode: 'match',
  round: 0,
  results: [],
  target: null,
  guess: null,
  phase: 'guess', // 'guess' | 'result' | 'summary'
};

// Storage is a convenience only; the game works fine without it.
const storage = {
  get(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* ignore */ }
  },
};

const bestKey = (mode) => `hueknew:best:${mode}`;

function getBest(mode) {
  const v = parseFloat(storage.get(bestKey(mode)));
  return Number.isFinite(v) ? v : null;
}

const average = (list) => list.reduce((sum, r) => sum + r.pct, 0) / list.length;

function emojiFor(pct) {
  if (pct >= 90) return '🟩';
  if (pct >= 70) return '🟨';
  if (pct >= 50) return '🟧';
  return '🟥';
}

/* ---------- Rendering ---------- */

function paintGuess() {
  const { mode, phase } = state;
  const hex = mode === 'color2hex' ? (phase === 'result' ? state.guess : null) : picker.hex;
  paintSwatch(els.guessSwatch, hex);
  els.guessUnknown.hidden = Boolean(hex);
  els.guessHex.textContent = phase === 'result' ? state.guess : '';
}

function renderStatus() {
  const { mode, phase, round, results } = state;
  els.roundLabel.textContent = phase === 'summary' ? 'Game over' : `Round ${round + 1} / ${ROUNDS}`;
  els.avgLabel.textContent = results.length ? `Average ${fmtPct(average(results))}` : '';
  const best = getBest(mode);
  els.bestLabel.textContent = best !== null ? `Best ${fmtPct(best)}` : '';
}

function selectTab(mode) {
  els.tabs.forEach((tab) => tab.setAttribute('aria-selected', String(tab.dataset.mode === mode)));
}

function render() {
  const { mode, phase, target } = state;
  const revealed = phase === 'result';

  selectTab(mode);
  els.modeHelp.textContent = MODES[mode].help;

  els.status.hidden = false;
  els.stage.hidden = phase === 'summary';
  els.summary.hidden = phase !== 'summary';
  els.controls.hidden = phase !== 'guess';
  els.result.hidden = phase !== 'result';

  els.picker.hidden = mode === 'color2hex';
  els.hexEntry.hidden = mode !== 'color2hex';

  const showCodeOnly = mode === 'hex2color' && !revealed;
  els.targetSwatch.classList.toggle('prompt', showCodeOnly);
  paintSwatch(els.targetSwatch, showCodeOnly ? null : target);
  els.targetHex.textContent = revealed || mode === 'hex2color' ? target : '';

  paintGuess();
  renderStatus();
}

/* ---------- Views ---------- */

function showRanked() {
  state.view = 'ranked';
  storage.set('hueknew:mode', 'ranked');
  selectTab('ranked');
  els.status.hidden = true;
  els.stage.hidden = true;
  els.summary.hidden = true;
  Ranked.show();
}

function showSolo(mode) {
  if (state.view === 'ranked') Ranked.hide();
  state.view = 'solo';
  newGame(mode);
}

/* ---------- Game flow ---------- */

function newGame(mode) {
  state.mode = mode;
  state.round = 0;
  state.results = [];
  storage.set('hueknew:mode', mode);
  startRound();
}

function startRound() {
  state.phase = 'guess';
  state.target = Color.random();
  state.guess = null;
  picker.enabled = true;
  picker.onChange = paintGuess;
  picker.reset();
  hexEntry.clear();
  render();
  if (state.mode === 'color2hex') hexEntry.focus();
  else picker.focus();
}

function submit() {
  if (state.phase !== 'guess') return;

  const guess = state.mode === 'color2hex' ? hexEntry.read() : picker.hex;
  if (!guess) return;

  const dE = Color.difference(state.target, guess);
  const pct = Color.score(state.target, guess);
  state.guess = guess;
  state.results.push({ target: state.target, guess, pct });
  state.phase = 'result';
  picker.enabled = false;

  els.scoreValue.textContent = fmtPct(pct);
  fillMeter(els.scoreMeter, pct);
  els.verdict.textContent = verdictFor(pct);
  els.hints.replaceChildren(...listItems(hintsFor(state.target, guess, state.mode)));
  els.delta.textContent = `ΔE 2000 = ${dE.toFixed(2)} (under 1 is invisible to most eyes)`;
  els.nextBtn.textContent = state.round === ROUNDS - 1 ? 'See results' : 'Next round';

  render();
  els.nextBtn.focus({ preventScroll: true });
}

function next() {
  state.round += 1;
  if (state.round >= ROUNDS) showSummary();
  else startRound();
}

function showSummary() {
  const { mode, results } = state;
  const avg = average(results);
  const prevBest = getBest(mode);
  const isBest = prevBest === null || avg > prevBest;
  if (isBest) storage.set(bestKey(mode), avg.toFixed(2));

  state.phase = 'summary';
  els.summaryMode.textContent = `${MODES[mode].label} · ${ROUNDS} rounds${isBest ? ' · New best!' : ''}`;
  els.summaryScore.textContent = fmtPct(avg);
  els.summaryVerdict.textContent = verdictFor(avg);
  els.roundList.replaceChildren(...results.map((r) => {
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="pair"><span></span><span></span></div>
      <span class="round-hexes"></span>
      <span class="round-score"></span>`;
    const [a, b] = li.querySelectorAll('.pair span');
    a.style.background = r.target;
    b.style.background = r.guess;
    li.querySelector('.round-hexes').textContent = `${r.target} → ${r.guess}`;
    li.querySelector('.round-score').textContent = fmtPct(r.pct);
    return li;
  }));
  els.shareBtn.textContent = 'Copy result';

  render();
  els.againBtn.focus({ preventScroll: true });
}

async function share() {
  const { mode, results } = state;
  const text = [
    `Hue Knew · ${MODES[mode].label} · ${fmtPct(average(results))}`,
    results.map((r) => emojiFor(r.pct)).join(''),
    location.origin + location.pathname,
  ].join('\n');

  try {
    await navigator.clipboard.writeText(text);
    els.shareBtn.textContent = 'Copied!';
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    els.shareBtn.textContent = ok ? 'Copied!' : 'Copy failed';
  }
}

/* ---------- Wiring ---------- */

els.tabs.forEach((tab) => tab.addEventListener('click', () => {
  if (tab.dataset.mode === 'ranked') showRanked();
  else showSolo(tab.dataset.mode);
}));

const solo = (fn) => () => { if (state.view === 'solo') fn(); };
els.submitBtn.addEventListener('click', solo(submit));
els.nextBtn.addEventListener('click', solo(next));
els.againBtn.addEventListener('click', () => newGame(state.mode));
els.shareBtn.addEventListener('click', share);

// Enter submits / advances. Buttons already handle Enter themselves.
document.addEventListener('keydown', (e) => {
  if (state.view !== 'solo' || e.key !== 'Enter' || e.target.tagName === 'BUTTON') return;
  e.preventDefault();
  if (state.phase === 'guess') submit();
  else if (state.phase === 'result') next();
  else newGame(state.mode);
});

const savedMode = storage.get('hueknew:mode');
if (savedMode === 'ranked') showRanked();
else showSolo(MODES[savedMode] ? savedMode : 'match');

// Mid-match tabs are locked, so a stray click can't abandon a duel.
Ranked.init({
  show: showRanked,
  busy(on) {
    els.tabs.forEach((tab) => { tab.disabled = on && tab.dataset.mode !== 'ranked'; });
  },
});
