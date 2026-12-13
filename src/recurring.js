// Recurring payments: rent, subscriptions, salary... added automatically on their date.
import * as db from './db.js';
import { localDate, parseAmount } from './util.js';

export const FREQUENCIES = ['weekly', 'monthly', 'quarterly', 'yearly'];
const MONTHS = { monthly: 1, quarterly: 3, yearly: 12 };
const PER_MONTH = { weekly: 52 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12 };

const pad = (n) => String(n).padStart(2, '0');
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12

export function isDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'));
}

/** The date after `date` for this schedule. Monthly ones keep their day (31st → 30th/28th in short months, back to 31st after). */
export function advance(date, frequency, anchorDay) {
  const [y, m, d] = date.split('-').map(Number);
  if (frequency === 'weekly') {
    const t = new Date(Date.UTC(y, m - 1, d + 7));
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }
  const total = y * 12 + (m - 1) + MONTHS[frequency];
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return `${ny}-${pad(nm)}-${pad(Math.min(anchorDay || d, daysIn(ny, nm)))}`;
}

export const perMonth = (r) => Math.round(r.amount * PER_MONTH[r.frequency] * 100) / 100;

export async function list(env) {
  const rows = (
    await env.DB.prepare(
      `SELECT r.*, c.name AS category_name, c.emoji AS category_emoji, c.kind AS category_kind
         FROM recurring r LEFT JOIN categories c ON c.id = r.category_id
        ORDER BY r.active DESC, r.next_date, r.id`
    ).all()
  ).results;
  return rows.map((r) => ({ ...r, per_month: perMonth(r) }));
}

export async function get(env, id) {
  return env.DB.prepare('SELECT * FROM recurring WHERE id = ?').bind(id).first();
}

/** Cleans what the dashboard sends. Returns { error } or the fields. */
export function clean(body, { partial = false } = {}) {
  const out = {};
  if (!partial || 'name' in body) {
    out.name = String(body.name || '').trim().slice(0, 80);
    if (!out.name) return { error: 'Give it a name' };
  }
  if (!partial || 'amount' in body) {
    const p = parseAmount(body.amount);
    if (!p) return { error: 'Enter an amount' };
    out.amount = p.amount;
  }
  if (!partial || 'direction' in body) out.direction = body.direction === 'in' ? 'in' : 'out';
  if (!partial || 'category_id' in body) out.category_id = Number(body.category_id) || null;
  if (!partial || 'frequency' in body) {
    out.frequency = FREQUENCIES.includes(body.frequency) ? body.frequency : 'monthly';
  }
  if (!partial || 'paid_via' in body) out.paid_via = body.paid_via === 'revolut' ? 'revolut' : 'other';
  if (!partial || 'note' in body) out.note = String(body.note || '').trim().slice(0, 500) || null;
  if (!partial || 'match_text' in body) out.match_text = String(body.match_text || '').trim().slice(0, 60) || null;
  if (!partial || 'end_date' in body) {
    if (body.end_date && !isDate(body.end_date)) return { error: 'The end date is not a date' };
    out.end_date = body.end_date || null;
  }
  if ('active' in body) out.active = body.active ? 1 : 0;
  if (!partial || 'first_date' in body) {
    if (!isDate(body.first_date)) return { error: 'Pick the date of the first (or next) payment' };
    out.next_date = body.first_date;
    out.anchor_day = Number(body.first_date.slice(8, 10));
  }
  return out;
}

export async function create(env, fields) {
  const keys = Object.keys(fields);
  const r = await env.DB.prepare(`INSERT INTO recurring (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .bind(...keys.map((k) => fields[k]))
    .run();
  return r.meta.last_row_id;
}

export async function update(env, id, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await env.DB.prepare(`UPDATE recurring SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
    .bind(...keys.map((k) => fields[k]), id)
    .run();
}

export async function remove(env, id) {
  // Past payments stay in your history; nothing new gets added.
  await env.DB.prepare('DELETE FROM recurring WHERE id = ?').bind(id).run();
}

const slack = (frequency) => (frequency === 'weekly' ? 2 : 10);

/** Adds the payment for one date unless it's already there (e.g. the bank already showed it). */
async function addInstance(env, r, date) {
  const w = slack(r.frequency);
  const exists = await env.DB.prepare(
    `SELECT id FROM transactions WHERE recurring_id = ? AND local_date BETWEEN date(?, '-${w} days') AND date(?, '+${w} days') LIMIT 1`
  )
    .bind(r.id, date, date)
    .first();
  if (exists) return false;
  try {
    await db.insertTransaction(env, {
      occurred_at: `${date}T12:00:00.000Z`,
      local_date: date,
      amount: r.amount,
      direction: r.direction,
      merchant: r.name,
      note: r.note || null,
      category_id: r.category_id,
      source: 'recurring',
      recurring_id: r.id,
    });
    return true;
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) return false;
    throw e;
  }
}

/** Adds every recurring payment that is due today or earlier. Safe to run as often as you like. */
export async function runRecurring(env, { only } = {}) {
  const today = localDate(new Date(), db.tz(env));
  const due = (
    await env.DB.prepare(`SELECT * FROM recurring WHERE active = 1 AND next_date <= ? ${only ? 'AND id = ?' : ''}`)
      .bind(...(only ? [today, only] : [today]))
      .all()
  ).results;
  let added = 0;
  for (const r of due) {
    let next = r.next_date;
    let guard = 0;
    while (next <= today && (!r.end_date || next <= r.end_date) && guard++ < 120) {
      if (await addInstance(env, r, next)) added++;
      next = advance(next, r.frequency, r.anchor_day);
    }
    await update(env, r.id, { next_date: next });
  }
  return added;
}

/**
 * A Revolut statement line whose description contains a recurring payment's
 * "statement text" (e.g. "Proximus"): link it, and use the real amount.
 * Returns true when handled.
 */
export async function matchBankLine(env, t) {
  if (!t.merchant) return false;
  const r = await env.DB.prepare(
    `SELECT * FROM recurring WHERE paid_via = 'revolut' AND match_text IS NOT NULL AND direction = ?
       AND INSTR(LOWER(?), LOWER(match_text)) > 0 ORDER BY LENGTH(match_text) DESC LIMIT 1`
  )
    .bind(t.direction, t.merchant)
    .first();
  if (!r) return false;
  const w = slack(r.frequency);
  const instance = await env.DB.prepare(
    `SELECT * FROM transactions WHERE recurring_id = ? AND bank_ref IS NULL
       AND local_date BETWEEN date(?, '-${w} days') AND date(?, '+${w} days')
     ORDER BY ABS(julianday(local_date) - julianday(?)) LIMIT 1`
  )
    .bind(r.id, t.date, t.date, t.date)
    .first();
  if (instance) {
    await db.updateTransaction(env, instance.id, { bank_ref: t.ref, amount: t.amount, local_date: t.date, occurred_at: `${t.date}T12:00:00.000Z` });
    return true;
  }
  // Charged before its usual date: record it now so the scheduled one is skipped.
  try {
    await db.insertTransaction(env, {
      occurred_at: `${t.date}T12:00:00.000Z`,
      local_date: t.date,
      amount: t.amount,
      direction: t.direction,
      currency: t.currency,
      merchant: r.name,
      note: r.note || null,
      category_id: r.category_id,
      source: 'bank',
      bank_ref: t.ref,
      recurring_id: r.id,
    });
  } catch (e) {
    if (!/UNIQUE/i.test(e.message)) throw e;
    return false;
  }
  return true;
}

/** Monthly totals and what's coming up in the next 31 days. */
export async function overview(env) {
  const rows = (await list(env)).filter((r) => r.active);
  const today = localDate(new Date(), db.tz(env));
  const horizon = new Date(Date.parse(today + 'T00:00:00Z') + 31 * 86400e3).toISOString().slice(0, 10);
  const upcoming = [];
  for (const r of rows) {
    let d = r.next_date;
    let guard = 0;
    while (d <= horizon && (!r.end_date || d <= r.end_date) && guard++ < 10) {
      if (d >= today) upcoming.push({ id: r.id, name: r.name, amount: r.amount, direction: r.direction, date: d, emoji: r.category_emoji });
      d = advance(d, r.frequency, r.anchor_day);
    }
  }
  upcoming.sort((a, b) => a.date.localeCompare(b.date));
  const sum = (dir) => Math.round(rows.filter((r) => r.direction === dir).reduce((s, r) => s + r.per_month, 0) * 100) / 100;
  return { count: rows.length, monthlyOut: sum('out'), monthlyIn: sum('in'), upcoming: upcoming.slice(0, 6) };
}
