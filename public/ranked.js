// Ranked 1v1 duels: sign-in, matchmaking, the live match and the result screen.
// The server (src/match.js) owns the game; this renders its snapshots and sends guesses.

import { $, MODES, fmtPct, verdictFor, hintsFor, listItems, paintSwatch, fillMeter, picker, hexEntry } from './ui.js';

const FIRST_TO = 3;
const ROUNDS = 5;
const ROUND_MS = 45e3;
const FINAL_REVEAL_MS = 4500;  // linger on the deciding round before the result screen
const PING_MS = 25e3;

const AUTH_ERRORS = {
  'google-cancelled': 'Google sign-in was cancelled.',
  'google-disabled': "Google sign-in isn't set up yet.",
  'google-token': 'Google sign-in failed. Please try again.',
  'bad-state': 'Sign-in expired. Please try again.',
  'unverified-email': "Your Google email isn't verified.",
  'email-not-allowed': "That email address isn't allowed.",
};

const els = {
  modeHelp: $('modeHelp'),
  lobby: $('lobby'),
  lobbyLoading: $('lobbyLoading'),
  signedOut: $('signedOut'),
  signedIn: $('signedIn'),
  googleBtn: $('googleBtn'),
  googleOff: $('googleOff'),
  devForm: $('devForm'),
  devInput: $('devInput'),
  meName: $('meName'),
  signOutBtn: $('signOutBtn'),
  meRating: $('meRating'),
  meRecord: $('meRecord'),
  findBtn: $('findBtn'),
  searching: $('searching'),
  searchTime: $('searchTime'),
  queueCount: $('queueCount'),
  cancelBtn: $('cancelBtn'),
  rankedError: $('rankedError'),
  board: $('board'),
  boardEmpty: $('boardEmpty'),

  hud: $('hud'),
  hudYouName: $('hudYouName'),
  hudYouRating: $('hudYouRating'),
  hudYouPips: $('hudYouPips'),
  hudThemName: $('hudThemName'),
  hudThemRating: $('hudThemRating'),
  hudThemPips: $('hudThemPips'),
  hudRound: $('hudRound'),
  hudClock: $('hudClock'),
  hudBar: $('hudBar'),
  hudNote: $('hudNote'),
  hudNoteText: $('hudNoteText'),
  resignBtn: $('resignBtn'),

  stage: $('stage'),
  targetSwatch: $('targetSwatch'),
  targetHex: $('targetHex'),
  guessSwatch: $('guessSwatch'),
  guessHex: $('guessHex'),
  guessUnknown: $('guessUnknown'),
  oppSwatch: $('oppSwatch'),
  oppLabel: $('oppLabel'),
  oppHex: $('oppHex'),
  oppUnknown: $('oppUnknown'),
  controls: $('controls'),
  picker: $('picker'),
  hexEntry: $('hexEntry'),
  submitBtn: $('submitBtn'),
  waitPanel: $('waitPanel'),
  waitTitle: $('waitTitle'),
  waitText: $('waitText'),
  result: $('result'),
  scoreValue: $('scoreValue'),
  scoreMeter: $('scoreMeter'),
  verdict: $('verdict'),
  versus: $('versus'),
  hints: $('hints'),
  delta: $('delta'),
  nextBtn: $('nextBtn'),
  nextIn: $('nextIn'),

  matchEnd: $('matchEnd'),
  endKicker: $('endKicker'),
  endScore: $('endScore'),
  endVerdict: $('endVerdict'),
  endRating: $('endRating'),
  endRounds: $('endRounds'),
  requeueBtn: $('requeueBtn'),
  lobbyBtn: $('lobbyBtn'),
};

let app = { show() {}, busy() {} };
let config = { google: false, dev: false };
let me;              // undefined while loading, null when signed out
let shown = false;
let queue = null;    // { ws, since, waiting }
let match = null;    // { id, ws, snap, deadline, retries, seenRound, revealedRound, autoSent, endAt, focus }

const wsUrl = (path) => `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${path}`;

function fmtClock(ms) {
  const t = Math.ceil(ms / 1000);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '±0');

const isBusy = () => Boolean(queue || (match && match.snap?.phase !== 'done'));

/* ---------- Data ---------- */

async function loadProfile() {
  const data = await fetch('/api/profile').then((r) => r.json());
  me = data.user;
  return data.activeMatch;
}

async function loadBoard() {
  const data = await fetch('/api/leaderboard').then((r) => r.json()).catch(() => null);
  if (!data) return;
  const row = (r) => {
    const li = document.createElement('li');
    li.classList.toggle('you', r.you);
    li.innerHTML = '<span class="board-rank"></span><span class="board-name"></span><span class="board-record"></span><span class="board-rating"></span>';
    const [rank, name, record, rating] = li.children;
    rank.textContent = r.rank;
    name.textContent = r.name;
    record.textContent = `${r.wins}–${r.losses}${r.draws ? `–${r.draws}` : ''}`;
    rating.textContent = r.rating;
    return li;
  };
  const rows = data.top.map(row);
  if (data.you) {
    const gap = document.createElement('li');
    gap.className = 'gap';
    gap.textContent = '⋯';
    rows.push(gap, row(data.you));
  }
  els.board.replaceChildren(...rows);
  els.boardEmpty.hidden = data.top.length > 0;
}

/* ---------- Matchmaking ---------- */

function findMatch() {
  if (queue || match) return;
  els.rankedError.textContent = '';
  const ws = new WebSocket(wsUrl('/api/queue'));
  queue = { ws, since: Date.now(), waiting: 1 };
  ws.onmessage = (e) => {
    if (queue?.ws !== ws || e.data === 'pong') return;
    const msg = JSON.parse(e.data);
    if (msg.type === 'queue') queue.waiting = msg.waiting;
    if (msg.type === 'matched') {
      queue = null;
      joinMatch(msg.matchId);
    }
    render();
  };
  ws.onclose = (e) => {
    if (queue?.ws !== ws) return;
    queue = null;
    els.rankedError.textContent = e.code === 4000
      ? 'You started searching in another tab.'
      : 'Lost connection to matchmaking. Try again.';
    render();
  };
  render();
}

function cancelSearch() {
  const q = queue;
  queue = null;
  q?.ws.close();
  render();
}

/* ---------- Match connection ---------- */

function joinMatch(id) {
  if (match?.id !== id) {
    match = { id, ws: null, snap: null, deadline: 0, retries: 0, seenRound: 0, revealedRound: 0, autoSent: 0, endAt: 0, focus: false };
  }
  const ws = new WebSocket(wsUrl(`/api/match/${id}`));
  match.ws = ws;
  ws.onmessage = (e) => {
    if (match?.ws !== ws || e.data === 'pong') return;
    const msg = JSON.parse(e.data);
    if (msg.type === 'state') onState(msg);
    else if (msg.type === 'gone') {
      leaveMatch();
      els.rankedError.textContent = 'That match has already ended.';
      render();
    }
  };
  ws.onclose = () => {
    if (match?.ws !== ws) return;
    match.ws = null;
    if (match.snap?.phase === 'done') return;
    // Reconnect with backoff; the server keeps our seat for 30 seconds.
    match.retries += 1;
    if (match.retries > 6) {
      leaveMatch();
      els.rankedError.textContent = 'Lost connection to the match.';
      render();
      return;
    }
    setTimeout(() => { if (match?.id === id && !match.ws) joinMatch(id); }, Math.min(8000, 400 * 2 ** match.retries));
    render();
  };
  render();
}

function leaveMatch() {
  const m = match;
  match = null;
  if (m?.ws) {
    m.ws.onclose = null;
    m.ws.close();
  }
}

function send(msg) {
  if (match?.ws?.readyState === WebSocket.OPEN) match.ws.send(JSON.stringify(msg));
}

function onState(s) {
  const prev = match.snap;
  match.snap = s;
  match.retries = 0;
  match.deadline = s.endsIn == null ? 0 : performance.now() + s.endsIn;

  const n = s.rounds.length;
  if (s.phase === 'guess' && n !== match.seenRound) {
    match.seenRound = n;
    picker.reset();
    hexEntry.clear();
    match.focus = true;
  }

  if (s.phase === 'done' && prev?.phase !== 'done') {
    // If a guess just decided it, show that round's reveal before the result screen.
    const last = s.rounds.at(-1);
    if (prev && last?.done && match.revealedRound < n) {
      match.endAt = Date.now() + FINAL_REVEAL_MS;
      setTimeout(render, FINAL_REVEAL_MS + 50);
    }
    loadProfile().then(render).catch(() => {});
    loadBoard();
  }
  render();
}

function submitGuess(auto = false) {
  const s = match?.snap;
  const round = s?.rounds.at(-1);
  if (s?.phase !== 'guess' || round.mine) return;
  const hex = round.mode === 'color2hex' ? hexEntry.read({ quiet: auto }) : picker.hex;
  if (!hex) return;
  send({ type: 'guess', hex });
  round.mine = hex; // optimistic; the next snapshot confirms it
  render();
}

/* ---------- Rendering ---------- */

function screen() {
  if (!match?.snap) return 'lobby';
  if (match.snap.phase === 'done' && Date.now() >= match.endAt) return 'end';
  return 'match';
}

function render() {
  app.busy(isBusy());
  if (!shown) return;
  const view = screen();
  els.lobby.hidden = view !== 'lobby';
  els.matchEnd.hidden = view !== 'end';
  els.hud.hidden = els.hudNote.hidden = els.stage.hidden = view !== 'match';
  if (view === 'lobby') renderLobby();
  else if (view === 'match') renderMatch();
  else renderEnd();
  tick();
}

function renderLobby() {
  els.modeHelp.textContent = 'Real-time 1v1 duels against people near your rating.';
  els.lobbyLoading.hidden = me !== undefined;
  els.signedOut.hidden = me !== null;
  els.signedIn.hidden = !me;

  if (me === null) {
    els.googleBtn.href = '/api/auth/google?return=/';
    els.googleBtn.classList.toggle('off', !config.google);
    els.googleOff.hidden = config.google;
    els.devForm.hidden = !config.dev;
  }
  if (!me) return;

  els.meName.textContent = me.name;
  els.meRating.textContent = me.rating;
  const record = `${me.wins}W ${me.losses}L${me.draws ? ` ${me.draws}D` : ''}`;
  els.meRecord.textContent = me.games ? `#${me.rank} · ${record}` : 'No ranked games yet';

  const searching = Boolean(queue || match);
  els.findBtn.hidden = searching;
  els.searching.hidden = !searching;
  els.cancelBtn.hidden = !queue;
  if (!searching) return;
  els.queueCount.textContent = match
    ? 'Opponent found. Joining…'
    : queue.waiting > 1 ? `${queue.waiting} players searching` : "You're the only one searching right now.";
}

function renderPips(el, points) {
  el.replaceChildren(...Array.from({ length: FIRST_TO }, (_, i) => {
    const pip = document.createElement('span');
    pip.classList.toggle('on', i < points);
    return pip;
  }));
  el.setAttribute('aria-label', `${points} of ${FIRST_TO} rounds won`);
}

function paintMatchGuess() {
  const round = match?.snap?.rounds.at(-1);
  if (!round || match.snap.phase !== 'guess') return;
  const hex = round.mine || (round.mode === 'color2hex' ? null : picker.hex);
  paintSwatch(els.guessSwatch, hex);
  els.guessUnknown.hidden = Boolean(hex);
  els.guessHex.textContent = round.mine || '';
}

function renderMatch() {
  const s = match.snap;
  const you = s.you;
  const them = 1 - you;
  const opp = s.players[them];
  const n = s.rounds.length;
  const round = s.rounds.at(-1);
  // A finished match still on this screen is lingering on its deciding round.
  const phase = s.phase === 'done' ? 'reveal' : s.phase;

  els.hudYouName.textContent = s.players[you].name;
  els.hudYouRating.textContent = s.players[you].rating;
  els.hudThemName.textContent = opp.name;
  els.hudThemRating.textContent = opp.rating;
  renderPips(els.hudYouPips, s.points[you]);
  renderPips(els.hudThemPips, s.points[them]);
  els.hudRound.textContent = phase === 'waiting' ? 'Waiting' : phase === 'countdown'
    ? 'Get ready' : `Round ${n}${n > ROUNDS ? ' · sudden death' : ''}`;

  let note = '';
  if (!match.ws) note = 'Reconnecting…';
  else if (!opp.connected && phase !== 'waiting') note = `${opp.name} disconnected. If they're not back within 30 seconds, you win.`;
  else if (phase === 'guess' && round.locked[them] && !round.mine) note = `${opp.name} has locked in. Hurry!`;
  els.hudNoteText.textContent = note;
  els.resignBtn.hidden = s.phase === 'done';

  const mode = round?.mode;
  els.modeHelp.textContent = mode && phase !== 'countdown' ? `${MODES[mode].label}. ${MODES[mode].help}` : 'Best of 5. The closer guess wins each round.';

  els.targetSwatch.classList.remove('prompt');
  els.oppSwatch.hidden = true;
  els.controls.hidden = true;
  els.result.hidden = true;
  els.waitPanel.hidden = true;
  picker.enabled = false;

  if (!round || phase === 'waiting' || phase === 'countdown') {
    paintSwatch(els.targetSwatch, null);
    els.targetHex.textContent = '';
    paintSwatch(els.guessSwatch, null);
    els.guessHex.textContent = '';
    els.guessUnknown.hidden = false;
    els.waitPanel.hidden = false;
    els.waitText.textContent = phase === 'waiting'
      ? `Waiting for ${opp.name} to connect.`
      : `You vs ${opp.name}. First to ${FIRST_TO} round wins takes the match.`;
    return;
  }

  if (phase === 'guess') {
    const locked = Boolean(round.mine);
    const showCodeOnly = mode === 'hex2color';
    els.targetSwatch.classList.toggle('prompt', showCodeOnly);
    paintSwatch(els.targetSwatch, showCodeOnly ? null : round.target);
    els.targetHex.textContent = showCodeOnly ? round.target : '';
    picker.onChange = paintMatchGuess;
    paintMatchGuess();

    els.controls.hidden = locked;
    els.picker.hidden = mode === 'color2hex';
    els.hexEntry.hidden = mode !== 'color2hex';
    picker.enabled = !locked;
    els.waitPanel.hidden = !locked;
    els.waitTitle.textContent = 'Locked in';
    els.waitText.textContent = round.locked?.[them] ? 'Scoring…' : `Waiting for ${opp.name}…`;

    if (match.focus && !locked) {
      match.focus = false;
      if (mode === 'color2hex') hexEntry.focus();
      else picker.focus();
    }
    return;
  }

  // Reveal: the round just decided.
  const mine = round.guesses[you];
  const theirs = round.guesses[them];
  paintSwatch(els.targetSwatch, round.target);
  els.targetHex.textContent = round.target;
  paintSwatch(els.guessSwatch, mine.hex);
  els.guessHex.textContent = mine.hex || 'No guess';
  els.guessUnknown.hidden = Boolean(mine.hex);
  els.oppSwatch.hidden = false;
  els.oppLabel.textContent = opp.name;
  paintSwatch(els.oppSwatch, theirs.hex);
  els.oppHex.textContent = theirs.hex || 'No guess';
  els.oppUnknown.hidden = Boolean(theirs.hex);

  els.result.hidden = false;
  els.nextBtn.hidden = true;
  els.delta.hidden = true;
  els.versus.hidden = false;
  els.nextIn.hidden = false;
  if (match.revealedRound !== n) {
    match.revealedRound = n;
    fillMeter(els.scoreMeter, mine.pct);
  }
  els.scoreValue.textContent = fmtPct(mine.pct);
  els.verdict.textContent = round.winner === you ? 'You take the round!'
    : round.winner === them ? `${opp.name} takes the round.` : 'Tied round. Nobody scores.';
  els.versus.replaceChildren(...[[you, 'You'], [them, opp.name]].map(([i, name]) => {
    const g = round.guesses[i];
    const li = document.createElement('li');
    li.classList.toggle('win', round.winner === i);
    li.innerHTML = '<span class="chip"></span><span class="versus-name"></span><span class="versus-pct"></span>';
    li.children[0].style.background = g.hex || 'transparent';
    li.children[1].textContent = name;
    li.children[2].textContent = g.hex ? fmtPct(g.pct) : 'No guess';
    return li;
  }));
  els.hints.replaceChildren(...listItems(mine.hex ? hintsFor(round.target, mine.hex, mode) : ['Out of time. Next round, lock in sooner.']));
}

function renderEnd() {
  const s = match.snap;
  const r = s.result;
  const you = s.you;
  const them = 1 - you;
  const opp = s.players[them].name;
  const won = r.winner === you;
  const lost = r.winner === them;

  els.modeHelp.textContent = '';
  els.endKicker.textContent = `Ranked · ${won ? 'Victory' : lost ? 'Defeat' : r.rated ? 'Draw' : 'No contest'}`;
  els.endScore.textContent = `${s.points[you]} – ${s.points[them]}`;
  els.endVerdict.textContent = {
    points: won ? `You beat ${opp}.` : `${opp} wins this one.`,
    draw: `Dead even after ${s.rounds.length} rounds.`,
    resign: won ? `${opp} resigned.` : 'You resigned.',
    forfeit: won ? `${opp} left the match.` : 'You were away too long and forfeited.',
    'no-show': `${opp} never showed up. No rating change.`,
    abandoned: 'Both players left. No rating change.',
  }[r.reason] || '';

  if (r.rated) {
    const before = r.before ? r.before[you] : r.ratings[you] - r.change[you];
    els.endRating.textContent = `Rating ${before} → ${r.ratings[you]} (${signed(r.change[you])})`;
  } else {
    els.endRating.textContent = '';
  }

  els.endRounds.replaceChildren(...s.rounds.map((round, i) => {
    const mine = round.guesses[you];
    const theirs = round.guesses[them];
    const li = document.createElement('li');
    li.innerHTML = `
      <div class="pair"><span></span><span></span><span></span></div>
      <span class="round-info"><b></b><span class="round-hexes"></span></span>
      <span class="round-score"></span>`;
    const [t, a, b] = li.querySelectorAll('.pair span');
    t.style.background = round.target;
    a.style.background = mine.hex || 'transparent';
    b.style.background = theirs.hex || 'transparent';
    li.querySelector('b').textContent = `${i + 1}. ${MODES[round.mode].label}`;
    const pct = (g) => (g.hex ? fmtPct(g.pct) : '—');
    li.querySelector('.round-hexes').textContent = `You ${pct(mine)} · ${opp} ${pct(theirs)}`;
    li.querySelector('.round-score').textContent = round.winner === you ? 'Won' : round.winner === them ? 'Lost' : 'Tie';
    return li;
  }));
}

// Clocks and countdowns; runs a few times a second while the ranked view is open.
function tick() {
  if (!shown) return;
  if (queue) els.searchTime.textContent = fmtClock(Date.now() - queue.since);
  const s = match?.snap;
  if (!s || screen() !== 'match') return;

  const left = match.deadline ? Math.max(0, match.deadline - performance.now()) : 0;
  const secs = Math.ceil(left / 1000);
  const round = s.rounds.at(-1);
  const n = s.rounds.length;
  els.hudClock.classList.toggle('urgent', s.phase === 'guess' && left < 10e3);

  if (s.phase === 'guess') {
    els.hudClock.textContent = fmtClock(left);
    els.hudBar.style.width = `${Math.min(100, (left / ROUND_MS) * 100)}%`;
    // Time's up: lock in whatever is on the picker (or a valid typed code).
    if (left <= 0 && !round.mine && match.autoSent !== n) {
      match.autoSent = n;
      submitGuess(true);
    }
  } else {
    els.hudClock.textContent = s.phase === 'countdown' ? String(secs)
      : s.phase === 'waiting' ? '' : `${s.points[s.you]} – ${s.points[1 - s.you]}`;
    els.hudBar.style.width = '0';
  }

  if (s.phase === 'waiting') els.waitTitle.textContent = 'Waiting for opponent…';
  if (s.phase === 'countdown') els.waitTitle.textContent = `Round 1 starts in ${secs}…`;
  if (s.phase === 'reveal') els.nextIn.textContent = `Round ${n + 1} starts in ${secs}…`;
  if (s.phase === 'done') els.nextIn.textContent = 'That settles it…';
}

setInterval(tick, 200);

// Keeps idle connections open through proxies; the server answers without waking up.
setInterval(() => {
  for (const ws of [queue?.ws, match?.ws]) if (ws?.readyState === WebSocket.OPEN) ws.send('ping');
}, PING_MS);

/* ---------- Wiring ---------- */

els.findBtn.addEventListener('click', findMatch);
els.cancelBtn.addEventListener('click', cancelSearch);
els.submitBtn.addEventListener('click', () => { if (shown && match) submitGuess(); });
els.resignBtn.addEventListener('click', () => {
  if (confirm('Resign this match? It counts as a loss.')) send({ type: 'resign' });
});
els.requeueBtn.addEventListener('click', () => {
  leaveMatch();
  findMatch();
});
els.lobbyBtn.addEventListener('click', () => {
  leaveMatch();
  render();
  loadBoard();
});

els.signOutBtn.addEventListener('click', async () => {
  await fetch('/api/auth/logout', { method: 'POST' });
  location.reload();
});

els.devForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const res = await fetch('/api/auth/dev', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: els.devInput.value }),
  });
  if (res.ok) location.reload();
});

document.addEventListener('keydown', (e) => {
  if (!shown || e.key !== 'Enter' || e.target.tagName === 'BUTTON' || e.target.tagName === 'INPUT' && e.target.type === 'email') return;
  if (match?.snap?.phase !== 'guess') return;
  e.preventDefault();
  submitGuess();
});

/* ---------- Entry points for app.js ---------- */

export const Ranked = {
  async init(hooks) {
    app = hooks;
    const err = location.hash.match(/auth-error=([\w-]+)/);
    if (err) {
      history.replaceState(null, '', location.pathname + location.search);
      els.rankedError.textContent = AUTH_ERRORS[err[1]] || 'Sign-in failed.';
      app.show();
    }

    let activeMatch = null;
    try {
      [config, activeMatch] = await Promise.all([fetch('/api/auth/config').then((r) => r.json()), loadProfile()]);
    } catch {
      me = null;
      els.rankedError.textContent = "Couldn't reach the server. Ranked play is unavailable.";
    }
    // Back into a match that's still running (e.g. after a reload).
    if (activeMatch) {
      app.show();
      joinMatch(activeMatch);
    }
    render();
  },

  show() {
    shown = true;
    render();
    loadBoard();
  },

  // Leaving the ranked tab (only possible when not searching or mid-match).
  hide() {
    shown = false;
    if (!isBusy()) leaveMatch();
    for (const el of [els.lobby, els.matchEnd, els.hud, els.hudNote, els.waitPanel, els.oppSwatch, els.versus, els.nextIn]) el.hidden = true;
    els.nextBtn.hidden = false;
    els.delta.hidden = false;
  },
};
