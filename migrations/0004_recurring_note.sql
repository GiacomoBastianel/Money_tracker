-- A note on each recurring payment, copied onto the payments it creates. Existing rows keep everything they have.
ALTER TABLE recurring ADD COLUMN note TEXT;
