// One ranked duel. The server picks every color, keeps the clock, scores guesses and
// updates ratings; clients only send guesses and render the snapshots they're sent.
//
// Phases: waiting (both players connecting) → countdown → guess ⇄ reveal → done.
// Best of 5: first to 3 round wins. If it's level after 5 rounds, sudden-death rounds
// follow until someone wins one (a draw after MAX_ROUNDS).

import { DurableObject } from 'cloudflare:workers';
import { Color } from '../public/color.js';

const FIRST_TO = 3;
const ROUNDS = 5;
const MAX_ROUNDS = 9;
const MODES = ['match', 'hex2color', 'color2hex'];   // rotated round by round

const NO_SHOW_MS = 30e3;     // both players must connect within this
const COUNTDOWN_MS = 3e3;
const ROUND_MS = 45e3;
const LAST_CALL_MS = 15e3;   // time left for the other player once one locks in
const GRACE_MS = 1500;       // network slack after a deadline
const REVEAL_MS = 7e3;
const FORFEIT_MS = 30e3;     // disconnected this long loses the match
const KEEP_MS = 60 * 60e3;   // keep a finished match around for reloads, then delete it

// Elo: bigger swings while a player is new.
const PROVISIONAL_GAMES = 10;
const kFactor = (games) => (games < PROVISIONAL_GAMES ? 40 : 24);
const MIN_RATING = 100;

export class Match extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get('s')) || null;
    });
  }

  // RPC from the Lobby.
  async setup({ id, players }) {
    this.s = {
      id,
      startedAt: Date.now(),
      players,                   // [{ id, name, rating }] as of queueing
      joined: [false, false],
      absentSince: [null, null],
      points: [0, 0],
      rounds: [],                // { mode, target, guesses: [{ hex, pct } | null, …], winner, done }
      phase: 'waiting',
      endsAt: Date.now() + NO_SHOW_MS,
      result: null,
    };
    await this.commit();
  }

  async fetch(request) {
    const me = JSON.parse(request.headers.get('x-player'));
    const { 0: client, 1: server } = new WebSocketPair();
    const idx = this.s ? this.s.players.findIndex((p) => p.id === me.id) : -1;
    if (idx < 0) {
      // Unknown or expired match: accept just to say so, so the client stops retrying.
      server.accept();
      server.send(JSON.stringify({ type: 'gone' }));
      server.close(4404, 'gone');
      return new Response(null, { status: 101, webSocket: client });
    }

    this.ctx.acceptWebSocket(server, [String(idx)]);
    const s = this.s;
    s.players[idx].name = me.name;
    s.joined[idx] = true;
    s.absentSince[idx] = null;
    if (s.phase === 'waiting' && s.joined.every(Boolean)) this.enter('countdown', COUNTDOWN_MS);
    await this.commit();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (!this.s) return;
    const idx = Number(this.ctx.getTags(ws)[0]);
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'guess') await this.guess(idx, msg.hex);
    else if (msg.type === 'resign' && this.s.phase !== 'done') await this.finish(1 - idx, 'resign');
    else return;
    await this.commit();
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch {}
    const s = this.s;
    if (!s || s.phase === 'done') return;
    const idx = Number(this.ctx.getTags(ws)[0]);
    if (!this.connected(idx, ws)) {
      s.absentSince[idx] = Date.now();
      await this.commit();
    }
  }

  webSocketError(ws) {
    return this.webSocketClose(ws);
  }

  async alarm() {
    const s = this.s;
    if (!s) return;
    const now = Date.now();

    if (s.phase === 'done') {
      if (now >= s.endsAt) {
        for (const ws of this.ctx.getWebSockets()) try { ws.close(1000, 'expired'); } catch {}
        await this.ctx.storage.deleteAll();
        this.s = null;
      }
      return;
    }

    if (s.phase === 'waiting' && now >= s.endsAt) {
      await this.finish(null, 'no-show');
    } else if (s.phase !== 'waiting') {
      const gone = [0, 1].filter((i) => s.absentSince[i] && now - s.absentSince[i] >= FORFEIT_MS);
      if (gone.length === 2) await this.finish(null, 'abandoned');
      else if (gone.length === 1) await this.finish(1 - gone[0], 'forfeit');
    }

    if (s.phase === 'countdown' && now >= s.endsAt) this.startRound();
    else if (s.phase === 'guess' && now >= s.endsAt + GRACE_MS) await this.endRound();
    else if (s.phase === 'reveal' && now >= s.endsAt) this.startRound();

    await this.commit();
  }

  // ---------- game flow ----------

  enter(phase, ms) {
    this.s.phase = phase;
    this.s.endsAt = Date.now() + ms;
  }

  startRound() {
    const n = this.s.rounds.length;
    this.s.rounds.push({ mode: MODES[n % MODES.length], target: Color.random(), guesses: [null, null], winner: null, done: false });
    this.enter('guess', ROUND_MS);
  }

  async guess(idx, hex) {
    const s = this.s;
    const round = s.rounds.at(-1);
    if (s.phase !== 'guess' || round.guesses[idx] || Date.now() > s.endsAt + GRACE_MS) return;
    hex = typeof hex === 'string' ? Color.parseHex(hex) : null;
    if (!hex) return;

    round.guesses[idx] = { hex, pct: Color.score(round.target, hex) };
    if (round.guesses.every(Boolean)) await this.endRound();
    else s.endsAt = Math.min(s.endsAt, Date.now() + LAST_CALL_MS);
  }

  async endRound() {
    const s = this.s;
    const round = s.rounds.at(-1);
    round.guesses = round.guesses.map((g) => g || { hex: null, pct: 0 });
    const [a, b] = round.guesses.map((g) => g.pct);
    round.winner = a > b ? 0 : b > a ? 1 : null;
    round.done = true;
    if (round.winner !== null) s.points[round.winner] += 1;

    const [p0, p1] = s.points;
    const leader = p0 > p1 ? 0 : p1 > p0 ? 1 : null;
    const played = s.rounds.length;
    if (Math.max(p0, p1) >= FIRST_TO || (played >= ROUNDS && leader !== null)) await this.finish(leader, 'points');
    else if (played >= MAX_ROUNDS) await this.finish(null, 'draw');
    else this.enter('reveal', REVEAL_MS);
  }

  async finish(winner, reason) {
    const s = this.s;
    if (s.phase === 'done') return;
    // A round in progress is abandoned, not scored.
    if (s.rounds.at(-1) && !s.rounds.at(-1).done) s.rounds.pop();
    s.phase = 'done';
    s.endsAt = Date.now() + KEEP_MS;
    const rated = reason !== 'no-show' && reason !== 'abandoned';
    s.result = { winner, reason, rated, change: [0, 0], ratings: s.players.map((p) => p.rating) };

    try {
      if (rated) Object.assign(s.result, await this.rate(winner, reason));
    } catch (err) {
      console.error('rating update failed', err);
      s.result.rated = false;
    }
    try {
      await this.env.LOBBY.get(this.env.LOBBY.idFromName('main')).finished(s.id, s.players.map((p) => p.id));
    } catch (err) {
      console.error('lobby notify failed', err);
    }
  }

  // Elo on the match result (win 1, draw ½, loss 0), using ratings as they are now.
  async rate(winner, reason) {
    const s = this.s;
    const db = this.env.DB;
    const ids = s.players.map((p) => p.id);
    const { results } = await db.prepare('SELECT id, rating, games FROM users WHERE id IN (?, ?)').bind(...ids).all();
    const [r0, r1] = ids.map((id) => results.find((r) => r.id === id));
    const score0 = winner === null ? 0.5 : winner === 0 ? 1 : 0;
    const expected0 = 1 / (1 + 10 ** ((r1.rating - r0.rating) / 400));
    const change = [
      Math.round(kFactor(r0.games) * (score0 - expected0)),
      Math.round(kFactor(r1.games) * (expected0 - score0)),
    ];
    const ratings = [r0, r1].map((r, i) => Math.max(MIN_RATING, r.rating + change[i]));

    const update = db.prepare(
      `UPDATE users SET rating = ?, games = games + 1, wins = wins + ?, losses = losses + ?, draws = draws + ? WHERE id = ?`,
    );
    const outcome = (i) => (winner === null ? [0, 0, 1] : winner === i ? [1, 0, 0] : [0, 1, 0]);
    const rounds = s.rounds.map(({ mode, target, guesses, winner: w }) => ({ mode, target, guesses, winner: w }));
    await db.batch([
      update.bind(ratings[0], ...outcome(0), ids[0]),
      update.bind(ratings[1], ...outcome(1), ids[1]),
      db.prepare(
        `INSERT INTO matches (id, player1, player2, winner, points1, points2, change1, change2, reason, rounds, started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(s.id, ids[0], ids[1], winner === null ? null : ids[winner], s.points[0], s.points[1],
        ratings[0] - r0.rating, ratings[1] - r1.rating, reason, JSON.stringify(rounds), s.startedAt, Date.now()),
    ]);
    return { change: [ratings[0] - r0.rating, ratings[1] - r1.rating], ratings, before: [r0.rating, r1.rating] };
  }

  // ---------- plumbing ----------

  connected(idx, except) {
    return this.ctx.getWebSockets(String(idx)).some((ws) => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  // What player `idx` may see: the opponent's guess stays hidden until the round ends.
  view(idx) {
    const s = this.s;
    return {
      type: 'state',
      you: idx,
      phase: s.phase,
      endsIn: s.phase === 'done' ? null : s.endsAt - Date.now(),
      players: s.players.map((p, i) => ({ name: p.name, rating: p.rating, connected: this.connected(i) })),
      points: s.points,
      rounds: s.rounds.map((r) =>
        r.done
          ? { mode: r.mode, target: r.target, guesses: r.guesses, winner: r.winner, done: true }
          : { mode: r.mode, target: r.target, locked: r.guesses.map(Boolean), mine: r.guesses[idx]?.hex ?? null, done: false }),
      result: s.result,
    };
  }

  // Save, push fresh snapshots to everyone, and set the alarm for the next deadline.
  async commit() {
    const s = this.s;
    if (!s) return;
    await this.ctx.storage.put('s', s);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      try { ws.send(JSON.stringify(this.view(Number(this.ctx.getTags(ws)[0])))); } catch {}
    }
    const times = [s.phase === 'guess' ? s.endsAt + GRACE_MS : s.endsAt];
    if (s.phase !== 'done') for (const t of s.absentSince) if (t) times.push(t + FORFEIT_MS);
    await this.ctx.storage.setAlarm(Math.min(...times));
  }
}
