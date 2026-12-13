# Hue Knew

How well do you know your colors? A color game with three modes and ranked 1v1 duels.

| Mode | Task |
|---|---|
| Match | look at a color and match it by eye with a color picker |
| Hex → Color | turn a hex code into a color |
| Color → Hex | see a color and type its hex code |
| Ranked | best of 5 against a person near your rating: both players get the same color, the closer guess wins the round |

You can play the three solo modes with no account. Ranked duels need "Sign in with Google". Players have
an Elo-style rating and a leaderboard.

## How it works

```
Browser (public/) ──► Cloudflare Worker (src/worker.js)
                        ├─ src/auth.js    Sign in with Google (OAuth code flow + PKCE), sessions in D1
                        ├─ src/lobby.js   Durable Object "Lobby": one matchmaking queue
                        ├─ src/match.js   Durable Object "Match": one per ranked duel (WebSocket)
                        └─ D1 "hue-knew": users, sessions, matches (schema.sql)
```

A daily cron trigger deletes expired sessions. The session cookie is HttpOnly. Only a SHA-256 hash of
the session token is stored.

## Setup

Requirements: Node.js 20 or newer and a Cloudflare account (free plan).

1. Log in: `npx wrangler login`.
2. Create your own D1 database and put its ID in `wrangler.jsonc` (`database_id`):

   ```bash
   npx wrangler d1 create hue-knew
   ```

3. Create the tables:

   ```bash
   npx wrangler d1 execute hue-knew --local --file schema.sql
   npx wrangler d1 execute hue-knew --remote --file schema.sql
   ```

4. Local development: make a file `.dev.vars` with the line `DEV_LOGIN=1`. This adds a "Dev sign-in"
   button that signs you in with any email address, with no Google account. Never set `DEV_LOGIN` in
   production. Then run `npx wrangler dev`.
5. Google sign-in: in the Google Cloud Console, create an OAuth client of the type "Web application".
   Add the redirect URI `https://<your-worker-domain>/api/auth/google/callback`. Then add the secrets:

   ```bash
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```

6. Deploy: `npx wrangler deploy`.

`public/privacy.html` is the privacy page that Google asks for on the OAuth consent screen. Change it
to your own details before you publish.

## License

MIT, see `LICENSE`.
