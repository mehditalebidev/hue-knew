-- Local:  npx wrangler d1 execute hue-knew --local  --file schema.sql
-- Remote: npx wrangler d1 execute hue-knew --remote --file schema.sql

CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,   -- canonical form (lowercase, no +tags, no gmail dots)
  name       TEXT,                   -- Google given name; shown to opponents and on the leaderboard
  created_at INTEGER NOT NULL,
  rating     INTEGER NOT NULL DEFAULT 1000,
  games      INTEGER NOT NULL DEFAULT 0,
  wins       INTEGER NOT NULL DEFAULT 0,
  losses     INTEGER NOT NULL DEFAULT 0,
  draws      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS users_rating ON users(rating DESC) WHERE games > 0;

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,       -- SHA-256 of the cookie value; the raw token is never stored
  user_id    INTEGER NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);

-- One row per finished ranked match.
CREATE TABLE IF NOT EXISTS matches (
  id         TEXT PRIMARY KEY,
  player1    INTEGER NOT NULL REFERENCES users(id),
  player2    INTEGER NOT NULL REFERENCES users(id),
  winner     INTEGER,                -- users.id, NULL for a draw
  points1    INTEGER NOT NULL,
  points2    INTEGER NOT NULL,
  change1    INTEGER NOT NULL,       -- rating change
  change2    INTEGER NOT NULL,
  reason     TEXT NOT NULL,          -- points | draw | resign | forfeit
  rounds     TEXT NOT NULL,          -- JSON: [{ mode, target, guesses: [{ hex, pct }, …], winner }]
  started_at INTEGER NOT NULL,
  ended_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS matches_player1 ON matches(player1, ended_at);
CREATE INDEX IF NOT EXISTS matches_player2 ON matches(player2, ended_at);
