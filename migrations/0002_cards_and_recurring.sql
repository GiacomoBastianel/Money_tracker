-- Apple Pay from any card, and recurring payments.

ALTER TABLE transactions ADD COLUMN card TEXT;          -- Wallet card name the payment came from
ALTER TABLE transactions ADD COLUMN recurring_id INTEGER; -- set when created by a recurring payment

-- One entry per recurring payment per date, even if two jobs run at once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_recurring ON transactions (recurring_id, local_date) WHERE recurring_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS recurring (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  amount      REAL NOT NULL,                 -- always positive
  direction   TEXT NOT NULL DEFAULT 'out' CHECK (direction IN ('out', 'in')),
  category_id INTEGER REFERENCES categories(id),
  frequency   TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
  anchor_day  INTEGER,                       -- day of month it falls on (monthly / quarterly / yearly)
  next_date   TEXT NOT NULL,                 -- YYYY-MM-DD of the next one to add
  end_date    TEXT,                          -- optional last date
  paid_via    TEXT NOT NULL DEFAULT 'other' CHECK (paid_via IN ('revolut', 'other')),
  match_text  TEXT,                          -- words that appear on the Revolut statement, e.g. "Proximus"
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
