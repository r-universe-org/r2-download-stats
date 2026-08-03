CREATE TABLE IF NOT EXISTS daily_downloads (
  day TEXT NOT NULL,      -- '2026-08-03'
  universe TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (day, universe)
);
