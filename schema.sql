-- Run once in Cloudflare: Storage & databases > D1 > tsoho-analytics > Console
CREATE TABLE IF NOT EXISTS events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       INTEGER NOT NULL,      -- milliseconds since 1970
  visit_id TEXT    NOT NULL,      -- random anonymous id, one per browser tab session
  page     TEXT    NOT NULL,      -- e.g. refinance
  variant  TEXT    NOT NULL DEFAULT '',
  type     TEXT    NOT NULL,      -- pageview, perf, click, seen, scroll, video, rage, leave, first_action
  t        INTEGER NOT NULL DEFAULT 0, -- seconds since the page opened
  data     TEXT    NOT NULL DEFAULT '{}',
  country  TEXT    NOT NULL DEFAULT '',
  region   TEXT    NOT NULL DEFAULT '',
  city     TEXT    NOT NULL DEFAULT '',
  bot      INTEGER NOT NULL DEFAULT 0,
  ua       TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_events_page_ts ON events (page, ts);
CREATE INDEX IF NOT EXISTS idx_events_visit   ON events (visit_id);
