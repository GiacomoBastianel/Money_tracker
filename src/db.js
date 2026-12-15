// Database access (Cloudflare D1 / SQLite).
import { localDate, randomToken, shiftMonth } from './util.js';

export const tz = (env) => env.TIMEZONE || 'Europe/Brussels';
export const currency = (env) => env.CURRENCY || 'EUR';

// ---------- settings ----------

export async function getSetting(env, key) {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return r ? r.value : null;
}

export async function setSetting(env, key, value) {
  if (value == null) {
    await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
    return;
  }
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, String(value))
    .run();
}

/** A setting that is created with a random value the first time it is needed. */
export async function getOrCreateSecret(env, key, bytes = 24) {
  let v = await getSetting(env, key);
  if (!v) {
    v = randomToken(bytes);
    await env.DB.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').bind(key, v).run();
    v = await getSetting(env, key);
  }
  return v;
}

export async function sessionSecret(env) {
  return env.SESSION_SECRET || getOrCreateSecret(env, 'session_secret', 32);
}

// ---------- categories ----------

export async function getCategories(env, { activeOnly = false } = {}) {
  const sql = `SELECT * FROM categories ${activeOnly ? 'WHERE active = 1' : ''} ORDER BY sort, id`;
  return (await env.DB.prepare(sql).all()).results;
}

export async function getCategory(env, id) {
  return env.DB.prepare('SELECT * FROM categories WHERE id = ?').bind(id).first();
}

export async function addCategory(env, { name, kind, emoji }) {
  const max = await env.DB.prepare('SELECT COALESCE(MAX(sort), 0) AS s FROM categories').first();
  const r = await env.DB.prepare('INSERT INTO categories (name, kind, emoji, sort) VALUES (?, ?, ?, ?)')
    .bind(name, kind, emoji || null, max.s + 10)
    .run();
  return r.meta.last_row_id;
}

export async function updateCategory(env, id, fields) {
  const allowed = ['name', 'emoji', 'budget', 'active', 'kind', 'sort'];
  const keys = Object.keys(fields).filter((k) => allowed.includes(k));
  if (!keys.length) return;
  await env.DB.prepare(`UPDATE categories SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .bind(...keys.map((k) => fields[k]), id)
    .run();
}

// ---------- transactions ----------

export async function insertTransaction(env, t) {
  const occurred = t.occurred_at || new Date().toISOString();
  const local = t.local_date || localDate(new Date(occurred), tz(env));
  const r = await env.DB.prepare(
    `INSERT INTO transactions (occurred_at, local_date, amount, direction, currency, merchant, note, category_id, source, bank_ref, status, categorised_at, card, recurring_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      occurred,
      local,
      Math.round(Math.abs(t.amount) * 100) / 100,
      t.direction === 'in' ? 'in' : 'out',
      t.currency || currency(env),
      t.merchant || null,
      t.note || null,
      t.category_id || null,
      t.source,
      t.bank_ref || null,
      t.category_id ? 'done' : 'pending',
      t.category_id ? new Date().toISOString() : null,
      t.card || null,
      t.recurring_id || null
    )
    .run();
  return r.meta.last_row_id;
}

export async function getTransaction(env, id) {
  return env.DB.prepare(
    `SELECT t.*, c.name AS category_name, c.emoji AS category_emoji, c.kind AS category_kind
       FROM transactions t LEFT JOIN categories c ON c.id = t.category_id WHERE t.id = ?`
  )
    .bind(id)
    .first();
}

export async function updateTransaction(env, id, fields) {
  const allowed = ['category_id', 'status', 'remind_at', 'tg_message_id', 'asked_count', 'note', 'merchant', 'amount', 'direction', 'local_date', 'occurred_at', 'bank_ref', 'categorised_at', 'card', 'recurring_id', 'original_amount'];
  const keys = Object.keys(fields).filter((k) => allowed.includes(k));
  if (!keys.length) return;
  await env.DB.prepare(`UPDATE transactions SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .bind(...keys.map((k) => fields[k]), id)
    .run();
}

export async function categorise(env, id, categoryId) {
  await updateTransaction(env, id, { category_id: categoryId, status: 'done', remind_at: null, categorised_at: new Date().toISOString() });
}

export async function deleteTransaction(env, id) {
  await env.DB.prepare('DELETE FROM transactions WHERE id = ?').bind(id).run();
}

export async function listTransactions(env, { month, needsCategory = false, limit = 500 } = {}) {
  const where = [];
  const binds = [];
  if (month) {
    where.push('t.local_date LIKE ?');
    binds.push(`${month}-%`);
  }
  if (needsCategory) where.push('t.category_id IS NULL');
  const sql = `SELECT t.*, c.name AS category_name, c.emoji AS category_emoji, c.kind AS category_kind
                 FROM transactions t LEFT JOIN categories c ON c.id = t.category_id
                 ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY t.local_date DESC, t.occurred_at DESC, t.id DESC LIMIT ?`;
  return (await env.DB.prepare(sql).bind(...binds, limit).all()).results;
}

export async function dueReminders(env, nowIso, limit = 25) {
  return (
    await env.DB.prepare(
      `SELECT * FROM transactions WHERE status = 'snoozed' AND category_id IS NULL AND remind_at IS NOT NULL AND remind_at <= ? ORDER BY remind_at LIMIT ?`
    )
      .bind(nowIso, limit)
      .all()
  ).results;
}

export async function uncategorised(env, limit = 50) {
  return (
    await env.DB.prepare(`SELECT * FROM transactions WHERE category_id IS NULL ORDER BY local_date, id LIMIT ?`).bind(limit).all()
  ).results;
}

export async function countUncategorised(env) {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN direction = 'out' THEN amount ELSE 0 END), 0) AS out_total FROM transactions WHERE category_id IS NULL`).first();
  return { count: r.n, outTotal: r.out_total };
}

/**
 * Something we already logged that this Revolut statement line confirms:
 * an Apple Pay payment made with a Revolut card (same amount, within 3 days),
 * or a recurring payment marked "paid from Revolut" (same amount, within 6 days).
 */
export async function findUnmatched(env, { amount, direction, local_date }) {
  const cards = JSON.stringify(await getBankCards(env));
  return env.DB.prepare(
    `SELECT t.* FROM transactions t LEFT JOIN recurring r ON r.id = t.recurring_id
      WHERE t.bank_ref IS NULL AND t.direction = ? AND ABS(COALESCE(t.original_amount, t.amount) - ?) < 0.005
        AND (
          (t.source IN ('phone', 'notification')
            AND (t.card IS NULL OR LOWER(t.card) IN (SELECT value FROM json_each(?)))
            AND t.local_date BETWEEN date(?, '-3 days') AND date(?, '+3 days'))
          OR (t.source = 'recurring' AND r.paid_via = 'revolut'
            AND t.local_date BETWEEN date(?, '-6 days') AND date(?, '+6 days'))
        )
      ORDER BY ABS(julianday(t.local_date) - julianday(?)), t.id LIMIT 1`
  )
    .bind(direction, amount, cards, local_date, local_date, local_date, local_date, local_date)
    .first();
}

// ---------- cards ----------

/** Wallet card names you've used with Apple Pay, most recent first. */
export async function seenCards(env) {
  return (
    await env.DB.prepare(
      `SELECT card, COUNT(*) AS n, MAX(occurred_at) AS last FROM transactions WHERE card IS NOT NULL AND card <> '' GROUP BY card ORDER BY last DESC LIMIT 30`
    ).all()
  ).results;
}

/** Lower-case names of the Wallet cards that are Revolut cards (their payments also show on the Revolut statement). */
export async function getBankCards(env) {
  const saved = await getSetting(env, 'bank_cards');
  if (saved) {
    try { return JSON.parse(saved).map((c) => String(c).toLowerCase()); } catch {}
  }
  return (await seenCards(env)).map((c) => c.card).filter((c) => /revolut/i.test(c)).map((c) => c.toLowerCase());
}

export async function bankRefExists(env, ref) {
  return !!(await env.DB.prepare('SELECT 1 FROM transactions WHERE bank_ref = ?').bind(ref).first());
}

// ---------- reporting ----------

// Money in each category kind: an income category counts money in as positive,
// spending/savings categories count money out as positive (so a refund lowers spending).
const SIGNED = `CASE WHEN c.kind = 'income'
                     THEN CASE WHEN t.direction = 'in' THEN t.amount ELSE -t.amount END
                     ELSE CASE WHEN t.direction = 'out' THEN t.amount ELSE -t.amount END END`;

export async function monthsSeries(env, endMonth, n = 12) {
  const start = shiftMonth(endMonth, -(n - 1));
  const rows = (
    await env.DB.prepare(
      `SELECT substr(t.local_date, 1, 7) AS month, c.kind AS kind, SUM(${SIGNED}) AS total
         FROM transactions t JOIN categories c ON c.id = t.category_id
        WHERE t.local_date >= ? AND t.local_date < ? AND c.kind IN ('income', 'expense', 'savings')
        GROUP BY month, kind`
    )
      .bind(`${start}-01`, `${shiftMonth(endMonth, 1)}-01`)
      .all()
  ).results;
  const out = [];
  for (let i = 0; i < n; i++) {
    const m = shiftMonth(start, i);
    const pick = (k) => Math.round((rows.find((r) => r.month === m && r.kind === k)?.total || 0) * 100) / 100;
    const income = pick('income');
    const spent = pick('expense');
    const saved = pick('savings');
    out.push({ month: m, income, spent, saved, left: Math.round((income - spent - saved) * 100) / 100 });
  }
  return out;
}

export async function categoryTotals(env, month) {
  return (
    await env.DB.prepare(
      `SELECT c.id, c.name, c.emoji, c.kind, c.budget, c.active, COALESCE(SUM(CASE WHEN t.id IS NULL THEN 0 ELSE ${SIGNED} END), 0) AS total, COUNT(t.id) AS n
         FROM categories c
         LEFT JOIN transactions t ON t.category_id = c.id AND t.local_date LIKE ?
        GROUP BY c.id ORDER BY c.sort, c.id`
    )
      .bind(`${month}-%`)
      .all()
  ).results.map((r) => ({ ...r, total: Math.round(r.total * 100) / 100 }));
}

export async function exportRows(env) {
  return (
    await env.DB.prepare(
      `SELECT t.local_date, t.merchant, t.direction, t.amount, t.currency, c.name AS category, c.kind AS type, t.note, t.source, t.card
         FROM transactions t LEFT JOIN categories c ON c.id = t.category_id ORDER BY t.local_date, t.id`
    ).all()
  ).results;
}
