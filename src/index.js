// Money tracker — a Cloudflare Worker.
//   /                  password-protected dashboard
//   /api/ingest        called by the iPhone Shortcut on every Apple Pay payment
//   /telegram/webhook  the Telegram bot
//   cron               reminders every 30 min, Revolut sync every 6 hours
import * as db from './db.js';
import { askAbout, handleUpdate, runReminders, setupTelegram, telegramStatus } from './telegram.js';
import { bankStatus, finishConnect, startConnect, syncBank, bankConfigured } from './bank.js';
import * as recurring from './recurring.js';
import { currentMonth, escapeHtml, hmacHex, html, isMonth, json, parseAmount, parseCookies, parseNotification, randomToken, safeEqual, sleep } from './util.js';
import APP_HTML from './ui/app.html';
import LOGIN_HTML from './ui/login.html';

const COOKIE = 'mt_session';
const SESSION_DAYS = 30;

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      console.error(e);
      return json({ error: e.message || String(e) }, e.status && e.status < 600 ? (e.status >= 400 ? 502 : 500) : 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(event.cron, env));
  },
};

async function runCron(cron, env) {
  const origin = await db.getSetting(env, 'origin');
  if (cron && cron.includes('*/6')) {
    const r = await syncBank(env);
    console.log('bank sync', JSON.stringify(r));
  } else {
    await recurring.runRecurring(env);
    await runReminders(env, origin);
  }
}

// ---------- auth ----------

async function sessionValue(env, exp) {
  const secret = await db.sessionSecret(env);
  const pw = await hmacHex(secret, `pw:${env.DASHBOARD_PASSWORD || ''}`);
  return hmacHex(secret, `session:${exp}:${pw}`);
}

async function isAuthed(request, env) {
  if (!env.DASHBOARD_PASSWORD) return false;
  const c = parseCookies(request.headers.get('cookie'))[COOKIE];
  if (!c) return false;
  const [exp, sig] = c.split('.');
  if (!exp || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await sessionValue(env, exp));
}

async function login(request, env) {
  const form = await request.formData();
  const password = String(form.get('password') || '');
  const fails = JSON.parse((await db.getSetting(env, 'login_fails')) || '{"n":0,"t":0}');
  if (fails.n >= 10 && Date.now() - fails.t < 15 * 60e3) {
    return html(page(LOGIN_HTML, { error: 'Too many attempts. Try again in 15 minutes.' }), 429);
  }
  if (!env.DASHBOARD_PASSWORD) return html(page(LOGIN_HTML, { error: 'Set the DASHBOARD_PASSWORD secret first (see the setup guide).' }), 500);
  const secret = await db.sessionSecret(env);
  const ok = safeEqual(await hmacHex(secret, password), await hmacHex(secret, env.DASHBOARD_PASSWORD));
  if (!ok) {
    const n = Date.now() - fails.t > 15 * 60e3 ? 1 : fails.n + 1;
    await db.setSetting(env, 'login_fails', JSON.stringify({ n, t: n === 1 ? Date.now() : fails.t }));
    await sleep(800);
    return html(page(LOGIN_HTML, { error: 'Wrong password.' }), 401);
  }
  await db.setSetting(env, 'login_fails', null);
  const exp = Date.now() + SESSION_DAYS * 86400e3;
  const value = `${exp}.${await sessionValue(env, exp)}`;
  return new Response(null, {
    status: 303,
    headers: { location: '/', 'set-cookie': `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}` },
  });
}

function page(template, { error = '' } = {}) {
  return template.replace('<!--ERROR-->', error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : '');
}

// ---------- routing ----------

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method;
  const origin = url.origin;

  if (pathname === '/telegram/webhook' && method === 'POST') return handleUpdate(request, env, await db.getSetting(env, 'origin'));
  if (pathname === '/api/ingest' && method === 'POST') return ingest(request, env, url);
  if (pathname === '/login' && method === 'POST') return login(request, env);
  if (pathname === '/logout') {
    return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` } });
  }
  if (pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n');

  const authed = await isAuthed(request, env);
  if (pathname === '/' && method === 'GET') {
    if (!authed) return html(page(LOGIN_HTML));
    if ((await db.getSetting(env, 'origin')) !== origin) await db.setSetting(env, 'origin', origin);
    return html(APP_HTML);
  }
  if (!authed) return pathname.startsWith('/api/') ? json({ error: 'Not logged in' }, 401) : Response.redirect(`${origin}/`, 303);

  if (pathname === '/bank/connect') {
    try {
      return Response.redirect(await startConnect(env, origin), 302);
    } catch (e) {
      return html(page(LOGIN_HTML.replace('Sign in', 'Revolut'), { error: e.message }).replace(/<form[\s\S]*<\/form>/, '<p><a href="/#settings">Back to settings</a></p>'), 500);
    }
  }
  if (pathname === '/bank/callback') {
    if (url.searchParams.get('error')) return Response.redirect(`${origin}/#settings?bank=error&msg=${encodeURIComponent(url.searchParams.get('error_description') || url.searchParams.get('error'))}`, 303);
    try {
      await finishConnect(env, { code: url.searchParams.get('code'), state: url.searchParams.get('state') });
      ctx.waitUntil(syncBank(env).catch((e) => console.error(e)));
      return Response.redirect(`${origin}/#settings?bank=connected`, 303);
    } catch (e) {
      return Response.redirect(`${origin}/#settings?bank=error&msg=${encodeURIComponent(e.message)}`, 303);
    }
  }

  if (pathname.startsWith('/api/')) return api(request, env, url, ctx);
  return new Response('Not found', { status: 404 });
}

// ---------- iPhone Shortcut ----------

async function ingest(request, env, url) {
  const token = await db.getOrCreateSecret(env, 'ingest_token');
  const given = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token') || '';
  let body = {};
  const type = request.headers.get('content-type') || '';
  if (type.includes('json')) body = await request.json().catch(() => ({}));
  else if (type.includes('form')) body = Object.fromEntries(await request.formData());
  if (!safeEqual(given || body.token, token)) return json({ error: 'Bad token' }, 401);

  const cur = db.currency(env);
  let parsed = parseAmount(body.amount, cur);
  let direction = body.direction === 'in' ? 'in' : 'out';
  let merchant = (body.merchant || body.name || '').toString().trim() || null;
  let source = 'phone';
  if (!parsed && (body.text || body.title || body.body)) {
    const n = parseNotification([body.title, body.subtitle, body.body, body.text].filter(Boolean).join(' — '), cur);
    if (!n) return json({ ok: true, ignored: 'no amount found in the notification' });
    parsed = n;
    direction = n.direction;
    merchant = merchant || n.merchant;
    source = 'notification';
  }
  if (!parsed) return json({ error: 'No amount' }, 400);

  // Both the Wallet and the notification automation may fire for one payment.
  const dup = await env.DB.prepare(
    `SELECT id FROM transactions WHERE source IN ('phone', 'notification') AND direction = ? AND ABS(COALESCE(original_amount, amount) - ?) < 0.005 AND occurred_at >= ? LIMIT 1`
  )
    .bind(direction, parsed.amount, new Date(Date.now() - 10 * 60e3).toISOString())
    .first();
  if (dup) return json({ ok: true, duplicateOf: dup.id });

  const id = await db.insertTransaction(env, {
    amount: parsed.amount,
    currency: parsed.currency,
    direction,
    merchant: merchant?.slice(0, 120),
    card: source === 'phone' && body.card ? String(body.card).trim().slice(0, 60) : source === 'notification' ? 'Revolut' : null,
    source,
  });
  const tx = await db.getTransaction(env, id);
  const sent = await askAbout(env, tx);
  return json({ ok: true, id, asked: !!sent.ok });
}

// ---------- dashboard API ----------

async function api(request, env, url, ctx) {
  const path = url.pathname.slice(5); // after /api/
  const method = request.method;
  if (method !== 'GET' && !(request.headers.get('content-type') || '').includes('application/json')) {
    return json({ error: 'Send JSON' }, 415);
  }
  const body = method === 'GET' || method === 'DELETE' ? {} : await request.json().catch(() => ({}));
  const tz = db.tz(env);
  let m;

  if (path === 'summary' && method === 'GET') {
    const month = isMonth(url.searchParams.get('month')) ? url.searchParams.get('month') : currentMonth(tz);
    await recurring.runRecurring(env);
    const [series, categories, unc, rec] = await Promise.all([db.monthsSeries(env, month, 12), db.categoryTotals(env, month), db.countUncategorised(env), recurring.overview(env)]);
    return json({ month, currency: db.currency(env), series, current: series[series.length - 1], categories, uncategorised: unc, recurring: rec, today: currentMonth(tz) });
  }

  if (path === 'transactions' && method === 'GET') {
    const month = isMonth(url.searchParams.get('month')) ? url.searchParams.get('month') : null;
    const needs = url.searchParams.get('needs') === '1';
    return json({ transactions: await db.listTransactions(env, { month: needs ? null : month, needsCategory: needs }) });
  }

  if (path === 'transactions' && method === 'POST') {
    const parsed = parseAmount(body.amount, db.currency(env));
    if (!parsed) return json({ error: 'Enter an amount' }, 400);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : null;
    const id = await db.insertTransaction(env, {
      amount: parsed.amount,
      currency: parsed.currency,
      direction: body.direction === 'in' ? 'in' : 'out',
      merchant: String(body.merchant || '').slice(0, 120) || null,
      note: String(body.note || '').slice(0, 500) || null,
      category_id: Number(body.category_id) || null,
      occurred_at: date ? `${date}T12:00:00.000Z` : undefined,
      local_date: date || undefined,
      source: 'manual',
    });
    return json({ ok: true, transaction: await db.getTransaction(env, id) });
  }

  if ((m = path.match(/^transactions\/(\d+)$/))) {
    const id = Number(m[1]);
    const tx = await db.getTransaction(env, id);
    if (!tx) return json({ error: 'Not found' }, 404);
    if (method === 'DELETE') {
      await db.deleteTransaction(env, id);
      return json({ ok: true });
    }
    if (method === 'PATCH') {
      const fields = {};
      if ('category_id' in body) {
        const cid = body.category_id ? Number(body.category_id) : null;
        Object.assign(fields, cid ? { category_id: cid, status: 'done', remind_at: null, categorised_at: new Date().toISOString() } : { category_id: null, status: 'pending' });
      }
      if ('note' in body) fields.note = String(body.note || '').slice(0, 500) || null;
      if ('merchant' in body) fields.merchant = String(body.merchant || '').slice(0, 120) || null;
      if ('amount' in body) {
        const p = parseAmount(body.amount, tx.currency);
        if (!p) return json({ error: 'Enter an amount' }, 400);
        fields.amount = p.amount;
        // Remember what was actually paid, so the bank sync still matches it.
        if (p.amount !== tx.amount && tx.original_amount == null && !tx.bank_ref) fields.original_amount = tx.amount;
      }
      if ('direction' in body) fields.direction = body.direction === 'in' ? 'in' : 'out';
      if ('date' in body && /^\d{4}-\d{2}-\d{2}$/.test(body.date)) Object.assign(fields, { local_date: body.date, occurred_at: `${body.date}T12:00:00.000Z` });
      await db.updateTransaction(env, id, fields);
      return json({ ok: true, transaction: await db.getTransaction(env, id) });
    }
  }

  if ((m = path.match(/^transactions\/(\d+)\/ask$/)) && method === 'POST') {
    const tx = await db.getTransaction(env, Number(m[1]));
    if (!tx) return json({ error: 'Not found' }, 404);
    const r = await askAbout(env, tx);
    return json({ ok: !!r.ok, error: r.ok ? undefined : r.description });
  }

  if (path === 'recurring' && method === 'GET') return json({ recurring: await recurring.list(env) });

  if (path === 'recurring' && method === 'POST') {
    const fields = recurring.clean(body);
    if (fields.error) return json(fields, 400);
    const id = await recurring.create(env, fields);
    const added = await recurring.runRecurring(env, { only: id });
    return json({ ok: true, id, added });
  }

  if ((m = path.match(/^recurring\/(\d+)$/))) {
    const id = Number(m[1]);
    const existing = await recurring.get(env, id);
    if (!existing) return json({ error: 'Not found' }, 404);
    if (method === 'DELETE') {
      await recurring.remove(env, id);
      return json({ ok: true });
    }
    if (method === 'PATCH') {
      const fields = recurring.clean(body, { partial: true });
      if (fields.error) return json(fields, 400);
      await recurring.update(env, id, fields);
      const added = await recurring.runRecurring(env, { only: id });
      return json({ ok: true, added });
    }
  }

  if (path === 'cards' && method === 'POST') {
    const cards = Array.isArray(body.revolut) ? body.revolut.map((c) => String(c).slice(0, 60)) : [];
    await db.setSetting(env, 'bank_cards', JSON.stringify(cards));
    return json({ ok: true });
  }

  if (path === 'categories' && method === 'GET') return json({ categories: await db.getCategories(env) });

  if (path === 'categories' && method === 'POST') {
    const name = String(body.name || '').trim().slice(0, 40);
    if (!name || !['income', 'expense', 'savings', 'ignore'].includes(body.kind)) return json({ error: 'Give it a name and a type' }, 400);
    try {
      const id = await db.addCategory(env, { name, kind: body.kind, emoji: String(body.emoji || '').slice(0, 8) });
      return json({ ok: true, category: await db.getCategory(env, id) });
    } catch (e) {
      return json({ error: /UNIQUE/.test(e.message) ? 'That category already exists' : e.message }, 400);
    }
  }

  if ((m = path.match(/^categories\/(\d+)$/)) && method === 'PATCH') {
    const fields = {};
    if ('budget' in body) fields.budget = body.budget === '' || body.budget == null ? null : parseAmount(body.budget)?.amount ?? null;
    if ('name' in body && String(body.name).trim()) fields.name = String(body.name).trim().slice(0, 40);
    if ('emoji' in body) fields.emoji = String(body.emoji || '').slice(0, 8) || null;
    if ('active' in body) fields.active = body.active ? 1 : 0;
    await db.updateCategory(env, Number(m[1]), fields);
    return json({ ok: true, category: await db.getCategory(env, Number(m[1])) });
  }

  if (path === 'settings' && method === 'GET') {
    const token = await db.getOrCreateSecret(env, 'ingest_token');
    return json({
      ingest: { url: `${url.origin}/api/ingest`, token },
      telegram: await telegramStatus(env),
      bank: await bankStatus(env),
      cards: { seen: await db.seenCards(env), revolut: await db.getBankCards(env) },
      timezone: tz,
      remindHour: Number(env.REMIND_HOUR || 19),
    });
  }

  if (path === 'telegram/setup' && method === 'POST') return json(await setupTelegram(env, url.origin));

  if (path === 'ingest-token/rotate' && method === 'POST') {
    const token = randomToken(24);
    await db.setSetting(env, 'ingest_token', token);
    return json({ ok: true, token });
  }

  if (path === 'bank/sync' && method === 'POST') {
    if (!bankConfigured(env)) return json({ error: 'Add the EB_APP_ID and EB_PRIVATE_KEY secrets first.' }, 400);
    try {
      return json({ ok: true, ...(await syncBank(env, { manual: true })) });
    } catch (e) {
      return json({ error: e.message }, 502);
    }
  }

  if (path === 'export.csv' && method === 'GET') {
    const rows = await db.exportRows(env);
    const cols = ['local_date', 'merchant', 'direction', 'amount', 'currency', 'category', 'type', 'note', 'source', 'card'];
    const cell = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@]/.test(s) && isNaN(Number(s))) s = `'${s}`;
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [['Date', 'Description', 'Direction', 'Amount', 'Currency', 'Category', 'Type', 'Note', 'Source', 'Card'].join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n');
    return new Response(csv, {
      headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="money-${new Date().toISOString().slice(0, 10)}.csv"` },
    });
  }

  return json({ error: 'Not found' }, 404);
}
