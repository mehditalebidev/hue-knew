// Drop-in "Sign in with Google" for a Cloudflare Worker + D1 (no dependencies).
// Authorization-code flow with PKCE, server-side sessions in D1, HttpOnly cookie.
//
// Wire it up in src/worker.js:
//   import { handleAuth, currentUser } from './auth.js';
//   const authResponse = await handleAuth(request, env);   // null when not an auth route
//   if (authResponse) return authResponse;
//   const user = await currentUser(request, env);          // { id, email, name } | null
//
// Needs: D1 binding "DB" with templates/schema.sql applied; secrets GOOGLE_CLIENT_ID and
// GOOGLE_CLIENT_SECRET. Local dev: DEV_LOGIN=1 in .dev.vars enables POST /api/auth/dev.
//
// Routes:
//   GET  /api/auth/config            → { google: bool, dev: bool }
//   GET  /api/auth/me                → { user: { email, name } | null }
//   GET  /api/auth/google?return=/x  → redirect to Google
//   GET  /api/auth/google/callback   → back from Google, sets session, redirects to return path
//   POST /api/auth/dev  {email}      → local-only sign-in (DEV_LOGIN=1)
//   POST /api/auth/logout

const SESSION_DAYS = 30;

// Return false to reject an address (e.g. disposable domains; see SKILL.md).
// `address` is the lowercase email Google verified.
function allowEmail(address) {
  return true;
}

// One identity per mailbox: lowercase, drop +tags, drop Gmail dots.
export function canonicalEmail(address) {
  let [local, domain] = address.toLowerCase().split('@');
  local = local.split('+')[0];
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replaceAll('.', '');
  return `${local}@${domain}`;
}

// ---------- helpers ----------

const json = (data, init = {}) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...init.headers },
  });

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (s) => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));

function cookies(request) {
  const out = {};
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const cookie = (name, value, { maxAge, path = '/' } = {}) =>
  `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; Secure; SameSite=Lax` +
  (maxAge != null ? `; Max-Age=${maxAge}` : '');

// Only same-site paths, never "//evil.com".
const safeReturn = (p) => (typeof p === 'string' && /^\/(?!\/)/.test(p) ? p : '/');

export const googleEnabled = (env) => Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

// ---------- sessions ----------

export async function currentUser(request, env) {
  const sid = cookies(request).sid;
  if (!sid) return null;
  return env.DB.prepare(
    `SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).bind(await sha256(sid), Date.now()).first();
}

// Upserts the account and returns a Set-Cookie header for a fresh session.
async function startSession(env, email, name) {
  const user = await env.DB.prepare(
    `INSERT INTO users (email, name, created_at) VALUES (?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET name = COALESCE(excluded.name, users.name)
     RETURNING id`,
  ).bind(email, name || null, Date.now()).first();
  const sid = randomToken();
  await env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256(sid), user.id, Date.now() + SESSION_DAYS * 864e5).run();
  return cookie('sid', sid, { maxAge: SESSION_DAYS * 86400 });
}

// Call from a daily cron: `await cleanupSessions(env)`.
export const cleanupSessions = (env) =>
  env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(Date.now()).run();

// ---------- routes ----------

const routes = {
  'GET /api/auth/config': (req, env) => json({ google: googleEnabled(env), dev: env.DEV_LOGIN === '1' }),

  async 'GET /api/auth/me'(req, env) {
    const u = await currentUser(req, env);
    return json({ user: u && { email: u.email, name: u.name || u.email.split('@')[0] } });
  },

  async 'GET /api/auth/google'(req, env) {
    const url = new URL(req.url);
    if (!googleEnabled(env)) return Response.redirect(`${url.origin}/#auth-error=google-disabled`, 302);
    const state = randomToken();
    const verifier = randomToken();
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
    const returnTo = safeReturn(url.searchParams.get('return'));
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.search = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: `${url.origin}/api/auth/google/callback`,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return new Response(null, {
      status: 302,
      headers: {
        location: auth.toString(),
        'set-cookie': cookie('g_oauth', `${state}.${verifier}.${encodeURIComponent(returnTo)}`, { maxAge: 600, path: '/api/auth/google' }),
      },
    });
  },

  async 'GET /api/auth/google/callback'(req, env) {
    const url = new URL(req.url);
    const [state, verifier, rawReturn] = (cookies(req).g_oauth || '').split('.');
    const returnTo = safeReturn(decodeURIComponent(rawReturn || '/'));
    const clear = cookie('g_oauth', '', { maxAge: 0, path: '/api/auth/google' });
    const fail = (code) => new Response(null, { status: 302, headers: { location: `/#auth-error=${code}`, 'set-cookie': clear } });
    if (url.searchParams.get('error')) return fail('google-cancelled');
    if (!state || state !== url.searchParams.get('state')) return fail('bad-state');

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: url.searchParams.get('code') || '',
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${url.origin}/api/auth/google/callback`,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      }),
    });
    if (!res.ok) {
      console.error('google token exchange', res.status, await res.text());
      return fail('google-token');
    }
    const { id_token } = await res.json();
    // The token came straight from Google over TLS, so its claims can be read without
    // re-verifying the signature (OpenID Connect Core §3.1.3.7).
    let claims;
    try {
      const bin = atob(id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'));
      claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    } catch {
      return fail('google-token');
    }
    const validIss = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
    if (!validIss || claims.aud !== env.GOOGLE_CLIENT_ID || claims.exp * 1000 < Date.now()) return fail('google-token');
    if (!claims.email || claims.email_verified !== true) return fail('unverified-email');
    const address = claims.email.toLowerCase();
    if (!allowEmail(address)) return fail('email-not-allowed');

    const session = await startSession(env, canonicalEmail(address), claims.given_name || claims.name);
    const headers = new Headers({ location: returnTo });
    headers.append('set-cookie', clear);
    headers.append('set-cookie', session);
    return new Response(null, { status: 302, headers });
  },

  // Local development only: DEV_LOGIN=1 lives in .dev.vars, which is never deployed.
  async 'POST /api/auth/dev'(req, env) {
    if (env.DEV_LOGIN !== '1') return json({ error: 'Not found' }, { status: 404 });
    const { email } = await req.json().catch(() => ({}));
    if (typeof email !== 'string' || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: 'invalid-email' }, { status: 400 });
    return json({ ok: true }, { headers: { 'set-cookie': await startSession(env, canonicalEmail(email.trim()), null) } });
  },

  async 'POST /api/auth/logout'(req, env) {
    const sid = cookies(req).sid;
    if (sid) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(sid)).run();
    return json({ ok: true }, { headers: { 'set-cookie': cookie('sid', '', { maxAge: 0 }) } });
  },
};

// Returns a Response for /api/auth/* routes, or null so the caller handles the request.
export async function handleAuth(request, env) {
  const url = new URL(request.url);
  const handler = routes[`${request.method} ${url.pathname}`];
  if (!handler) return null;
  // Cookie-authenticated POSTs must come from our own pages.
  const origin = request.headers.get('origin');
  if (request.method === 'POST' && origin && origin !== url.origin) return json({ error: 'bad-origin' }, { status: 403 });
  return handler(request, env);
}
