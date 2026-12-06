"use strict";
const { Pool } = require("pg");

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set. On Heroku add the Postgres add-on: heroku addons:create heroku-postgresql:essential-0");
  process.exit(1);
}
// Heroku Postgres requires TLS but uses a certificate chain Node does not trust by default.
const local = /localhost|127\.0\.0\.1|@\/|sslmode=disable/.test(url);
const pool = new Pool({
  connectionString: url,
  ssl: local ? false : { rejectUnauthorized: false },
  max: 8,
});
pool.on("error", (e) => console.error("Postgres pool error:", e.message));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  code         TEXT PRIMARY KEY,
  name         TEXT NOT NULL DEFAULT '',
  exam_date    TEXT NOT NULL DEFAULT '',
  mode         TEXT NOT NULL DEFAULT 'type',
  stage        TEXT NOT NULL DEFAULT 'exam',
  cur          INT  NOT NULL DEFAULT 0,
  answers      JSONB NOT NULL DEFAULT '[]'::jsonb,
  rec          JSONB NOT NULL DEFAULT '[]'::jsonb,
  final_text   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS recordings (
  code       TEXT NOT NULL REFERENCES sessions(code) ON DELETE CASCADE,
  q          INT  NOT NULL CHECK (q BETWEEN 0 AND 7),
  mime       TEXT NOT NULL,
  size       INT  NOT NULL,
  data       BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (code, q)
);
CREATE INDEX IF NOT EXISTS sessions_updated_idx ON sessions (updated_at);
-- v2: university choice and a per-session random question list (up to 10 of a 40-question bank)
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS uni    TEXT NOT NULL DEFAULT 'ulaw';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS course TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS campus TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS intake TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS qs     JSONB;
ALTER TABLE recordings DROP CONSTRAINT IF EXISTS recordings_q_check;
ALTER TABLE recordings ADD CONSTRAINT recordings_q_check CHECK (q BETWEEN 0 AND 9);
`;

async function init() {
  await pool.query(SCHEMA);
}
module.exports = { pool, init };
