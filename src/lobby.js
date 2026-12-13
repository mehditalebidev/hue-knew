// Matchmaking: one Lobby for everyone. Players wait on a hibernating WebSocket; the lobby
// pairs the closest ratings, widening the allowed gap the longer someone waits, then
// creates a Match and tells both sockets where to go.

import { DurableObject } from 'cloudflare:workers';

const BASE_WINDOW = 150;      // rating gap accepted straight away
const WIDEN_PER_SEC = 50;     // …growing by this much per second of waiting
const RETRY_MS = 2000;        // re-check the queue while anyone is waiting
const ACTIVE_MS = 30 * 60e3;  // a match older than this no longer blocks queueing

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // Each waiting socket carries its player: { id, name, rating, joinedAt, pairing? }.
  waiting() {
    return this.ctx.getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .map((ws) => ({ ws, p: ws.deserializeAttachment() }))
      .filter(({ p }) => p && !p.pairing);
  }

  async fetch(request) {
    const me = JSON.parse(request.headers.get('x-player'));
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);

    // Still in a match (e.g. reloaded the page): send them straight back to it.
    const active = await this.activeMatch(me.id);
    if (active) {
      server.send(JSON.stringify({ type: 'matched', matchId: active }));
      server.close(1000, 'matched');
      return new Response(null, { status: 101, webSocket: client });
    }

    // One queue entry per person: a second tab replaces the first.
    for (const { ws, p } of this.waiting()) {
      if (p.id === me.id) {
        ws.serializeAttachment({ ...p, pairing: true });
        ws.close(4000, 'replaced');
      }
    }
    server.serializeAttachment({ ...me, joinedAt: Date.now() });
    this.lastCount = null; // make sure the newcomer hears the count
    await this.pair();
    return new Response(null, { status: 101, webSocket: client });
  }

  async alarm() {
    await this.pair();
  }

  webSocketMessage() {}

  webSocketClose(ws) {
    try { ws.close(); } catch {}
    this.broadcastCount();
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }

  async pair() {
    const now = Date.now();
    const window = (p) => BASE_WINDOW + ((now - p.joinedAt) / 1000) * WIDEN_PER_SEC;
    let queue = this.waiting().sort((a, b) => a.p.joinedAt - b.p.joinedAt);
    const pairs = [];
    while (queue.length > 1) {
      const [a, ...rest] = queue;
      let best = null;
      for (const b of rest) {
        const gap = Math.abs(a.p.rating - b.p.rating);
        if (b.p.id !== a.p.id && gap <= Math.max(window(a.p), window(b.p)) && (!best || gap < best.gap)) best = { b, gap };
      }
      if (best) {
        pairs.push([a, best.b]);
        queue = rest.filter((x) => x !== best.b);
      } else {
        queue = rest;
      }
    }

    // Mark before awaiting so an interleaved pair() can't grab the same sockets.
    for (const { ws, p } of pairs.flat()) ws.serializeAttachment({ ...p, pairing: true });
    await Promise.all(pairs.map((pair) => this.start(pair)));

    this.broadcastCount();
    if (this.waiting().length && !(await this.ctx.storage.getAlarm())) {
      await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    }
  }

  async start(pair) {
    const matchId = crypto.randomUUID();
    const players = pair.map(({ p }) => ({ id: p.id, name: p.name, rating: p.rating }));
    try {
      await this.env.MATCH.get(this.env.MATCH.idFromName(matchId)).setup({ id: matchId, players });
    } catch (err) {
      console.error('match setup failed', err);
      for (const { ws, p } of pair) ws.serializeAttachment({ ...p, pairing: false });
      return;
    }
    const until = Date.now() + ACTIVE_MS;
    await this.ctx.storage.put(Object.fromEntries(players.map((p) => [`active:${p.id}`, { matchId, until }])));
    for (const { ws } of pair) {
      try {
        ws.send(JSON.stringify({ type: 'matched', matchId }));
        ws.close(1000, 'matched');
      } catch {}
    }
  }

  // Tell waiting players how many are searching, only when that changes.
  broadcastCount() {
    const queue = this.waiting();
    if (queue.length === this.lastCount) return;
    this.lastCount = queue.length;
    const msg = JSON.stringify({ type: 'queue', waiting: queue.length });
    for (const { ws } of queue) try { ws.send(msg); } catch {}
  }

  // RPC from the Worker: the match this user is still playing, if any.
  async activeMatch(userId) {
    const entry = await this.ctx.storage.get(`active:${userId}`);
    if (!entry) return null;
    if (entry.until > Date.now()) return entry.matchId;
    await this.ctx.storage.delete(`active:${userId}`);
    return null;
  }

  // RPC from a Match when it ends.
  async finished(matchId, userIds) {
    for (const id of userIds) {
      const entry = await this.ctx.storage.get(`active:${id}`);
      if (entry?.matchId === matchId) await this.ctx.storage.delete(`active:${id}`);
    }
  }
}
