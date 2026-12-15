-- The amount a payment had before you first edited it, so the Revolut sync still recognises it. Existing rows keep everything they have.
ALTER TABLE transactions ADD COLUMN original_amount REAL;
