-- Money tracker schema

CREATE TABLE IF NOT EXISTS categories (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  name    TEXT NOT NULL UNIQUE,
  kind    TEXT NOT NULL CHECK (kind IN ('income', 'expense', 'savings', 'ignore')),
  emoji   TEXT,
  budget  REAL,
  sort    INTEGER NOT NULL DEFAULT 0,
  active  INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS transactions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at    TEXT NOT NULL,              -- ISO timestamp (UTC)
  local_date     TEXT NOT NULL,              -- YYYY-MM-DD in your time zone, used for months
  amount         REAL NOT NULL,              -- always positive
  direction      TEXT NOT NULL CHECK (direction IN ('out', 'in')),
  currency       TEXT NOT NULL DEFAULT 'EUR',
  merchant       TEXT,
  note           TEXT,
  category_id    INTEGER REFERENCES categories(id),
  source         TEXT NOT NULL,              -- phone | notification | bank | manual
  bank_ref       TEXT UNIQUE,                -- id from the bank once matched
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'snoozed', 'done')),
  remind_at      TEXT,
  tg_message_id  INTEGER,
  asked_count    INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  categorised_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tx_local_date ON transactions (local_date);
CREATE INDEX IF NOT EXISTS idx_tx_status ON transactions (status, remind_at);
CREATE INDEX IF NOT EXISTS idx_tx_tg ON transactions (tg_message_id);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

INSERT OR IGNORE INTO categories (name, kind, emoji, sort) VALUES
  ('Salary',            'income',  '💼', 10),
  ('Other income',      'income',  '💶', 20),
  ('Rent / mortgage',   'expense', '🏠', 30),
  ('Groceries',         'expense', '🛒', 40),
  ('Utilities & bills', 'expense', '💡', 50),
  ('Transport',         'expense', '🚆', 60),
  ('Eating out',        'expense', '🍽️', 70),
  ('Shopping',          'expense', '🛍️', 80),
  ('Health',            'expense', '🩺', 90),
  ('Subscriptions',     'expense', '📺', 100),
  ('Fun & going out',   'expense', '🎉', 110),
  ('Travel',            'expense', '✈️', 120),
  ('Gifts',             'expense', '🎁', 130),
  ('Other spending',    'expense', '📦', 140),
  ('Savings',           'savings', '🐷', 150),
  ('Investments',       'savings', '📈', 160),
  ('Transfer / ignore', 'ignore',  '🔁', 170);
