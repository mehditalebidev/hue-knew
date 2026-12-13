// Hue Knew: solo color games (all client-side) plus ranked 1v1 duels.
// /api/* runs here; everything else is served from ./public.
//
//   /api/auth/*        Google sign-in (auth.js)
//   GET /api/profile   your rating, record, rank, and any match you're still in
//   GET /api/leaderboard
//   GET /api/queue     WebSocket → Lobby DO (matchmaking)
//   GET /api/match/:id WebSocket → Match DO (one per duel)

import { handleAuth, currentUser, cleanupSessions } from './auth.js';
import { Lobby } from './lobby.js';
import { Match } from './match.js';

export { Lobby, Match };

const LEADERBOARD_SIZE = 20;

const json = (data, init = {}) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...init.headers },
  });

// Public name: the Google first name, never anything derived from the email address.
export const displayName = (u) => u.name || `Player ${u.id}`;

const lobby = (env) => env.LOBBY.get(env.LOBBY.idFromName('main'));

async function player(env, userId) {
  const row = await env.DB.prepare(
    `SELECT id, name, rating, games, wins, losses, draws,
       (SELECT COUNT(*) + 1 FROM users o WHERE o.games > 0 AND o.rating > u.rating) AS rank
     FROM users u WHERE id = ?`,
  ).bind(userId).first();
  return { ...row, name: displayName(row), rank: row.games > 0 ? row.rank : null };
}

// WebSockets skip CORS, so check the Origin ourselves before trusting the session cookie.
function socketGuard(request) {
  if (request.headers.get('upgrade') !== 'websocket') return json({ error: 'expected-websocket' }, { status: 426 });
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'bad-origin' }, { status: 403 });
  return null;
}

// The Durable Object trusts this header; it only ever comes from here.
function withPlayer(request, p) {
  const headers = new Headers(request.headers);
  headers.set('x-player', JSON.stringify({ id: p.id, name: p.name, rating: p.rating }));
  return new Request(request, { headers });
}

const routes = {
  async 'GET /api/profile'(req, env, user) {
    if (!user) return json({ user: null });
    const [me, activeMatch] = await Promise.all([player(env, user.id), lobby(env).activeMatch(user.id)]);
    return json({ user: me, activeMatch });
  },

  async 'GET /api/leaderboard'(req, env, user) {
    const { results } = await env.DB.prepare(
      `SELECT id, name, rating, wins, losses, draws FROM users WHERE games > 0
       ORDER BY rating DESC, games DESC, id LIMIT ?`,
    ).bind(LEADERBOARD_SIZE).all();
    const row = (u, rank) => ({
      rank, name: displayName(u), rating: u.rating, wins: u.wins, losses: u.losses, draws: u.draws, you: u.id === user?.id,
    });
    const top = results.map((u, i) => row(u, i + 1));
    let you = null;
    if (user && !top.some((r) => r.you)) {
      const me = await player(env, user.id);
      if (me.rank) you = row(me, me.rank);
    }
    return json({ top, you });
  },

  async 'GET /api/queue'(req, env, user) {
    if (!user) return json({ error: 'signed-out' }, { status: 401 });
    return lobby(env).fetch(withPlayer(req, await player(env, user.id)));
  },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      const authResponse = await handleAuth(request, env);
      if (authResponse) return authResponse;

      const matchPath = url.pathname.match(/^\/api\/match\/([0-9a-f-]{36})$/);
      if (matchPath) {
        const blocked = socketGuard(request);
        if (blocked) return blocked;
        const user = await currentUser(request, env);
        if (!user) return json({ error: 'signed-out' }, { status: 401 });
        const stub = env.MATCH.get(env.MATCH.idFromName(matchPath[1]));
        return stub.fetch(withPlayer(request, await player(env, user.id)));
      }

      const handler = routes[`${request.method} ${url.pathname}`];
      if (!handler) {
        return url.pathname.startsWith('/api/') ? json({ error: 'Not found' }, { status: 404 }) : env.ASSETS.fetch(request);
      }
      if (url.pathname === '/api/queue') {
        const blocked = socketGuard(request);
        if (blocked) return blocked;
      }
      return await handler(request, env, await currentUser(request, env));
    } catch (err) {
      console.error(err);
      return json({ error: 'server-error' }, { status: 500 });
    }
  },

  async scheduled(controller, env) {
    await cleanupSessions(env);
  },
};
