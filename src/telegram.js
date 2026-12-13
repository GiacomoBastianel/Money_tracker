// The Telegram bot: asks what each payment was, with category buttons and "Remind me tomorrow".
import * as db from './db.js';
import { escapeHtml, fmtMoney, fmtLocalDateTime, fmtLocalDay, hmacHex, localDate, parseAmount, randomToken, safeEqual, tomorrowAt, currentMonth } from './util.js';

const API = 'https://api.telegram.org';

export async function tg(env, method, body) {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, description: 'TELEGRAM_BOT_TOKEN is not set' };
  try {
    const r = await fetch(`${env.TELEGRAM_API || API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
    if (!j.ok) console.warn(`telegram ${method} failed: ${j.description}`);
    return j;
  } catch (e) {
    console.warn(`telegram ${method} error: ${e.message}`);
    return { ok: false, description: e.message };
  }
}

export async function webhookSecret(env) {
  return (await hmacHex(await db.sessionSecret(env), 'telegram-webhook')).slice(0, 48);
}

export async function ownerChat(env) {
  return env.TELEGRAM_CHAT_ID || (await db.getSetting(env, 'tg_chat_id'));
}

export async function sendText(env, text, extra = {}) {
  const chat = await ownerChat(env);
  if (!chat) return { ok: false, description: 'Telegram is not linked yet' };
  return tg(env, 'sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
}

// ---------- the question ----------

function describe(env, tx) {
  const money = fmtMoney(tx.amount, tx.currency);
  const who = tx.merchant ? escapeHtml(tx.merchant) : 'an unknown merchant';
  const when = tx.source === 'bank' ? fmtLocalDay(tx.local_date) : fmtLocalDateTime(tx.occurred_at, db.tz(env));
  const via =
    tx.source === 'phone' ? `Apple Pay${tx.card ? ' · ' + escapeHtml(tx.card) : ''}` : { notification: 'Revolut notification', bank: 'Revolut statement', manual: 'added by you', recurring: 'recurring' }[tx.source] || tx.source;
  const joiner = tx.source === 'manual' ? ' · ' : tx.direction === 'in' ? ' from ' : ' at ';
  const verb = `${tx.direction === 'in' ? '💰' : '💸'} <b>${money}</b>${tx.merchant || tx.source !== 'manual' ? joiner + who : ''}`;
  return `${verb}\n<i>${when} · ${via}</i>`;
}

async function keyboardFor(env, tx) {
  const cats = await db.getCategories(env, { activeOnly: true });
  const wanted = tx.direction === 'in' ? ['income', 'savings', 'ignore'] : ['expense', 'savings', 'ignore'];
  const list = cats.filter((c) => wanted.includes(c.kind)).sort((a, b) => wanted.indexOf(a.kind) - wanted.indexOf(b.kind) || a.sort - b.sort);
  const rows = [];
  for (let i = 0; i < list.length; i += 2) {
    rows.push(list.slice(i, i + 2).map((c) => ({ text: `${c.emoji ? c.emoji + ' ' : ''}${c.name}`, callback_data: `c:${tx.id}:${c.id}` })));
  }
  rows.push([{ text: '⏰ Remind me tomorrow', callback_data: `s:${tx.id}` }]);
  return { inline_keyboard: rows };
}

/** Sends the "what was this?" question for one transaction. */
export async function askAbout(env, tx, { reminder = false } = {}) {
  const intro = reminder ? '⏰ <b>Reminder:</b> you asked me to check this one later.\n\n' : '';
  const r = await sendText(env, `${intro}${describe(env, tx)}\n\nWhat was this?`, { reply_markup: await keyboardFor(env, tx) });
  if (r.ok) {
    await db.updateTransaction(env, tx.id, { tg_message_id: r.result.message_id, asked_count: (tx.asked_count || 0) + 1, status: 'pending', remind_at: null });
  }
  return r;
}

// ---------- webhook ----------

export async function handleUpdate(request, env, origin) {
  const secret = request.headers.get('x-telegram-bot-api-secret-token');
  if (!safeEqual(secret, await webhookSecret(env))) return new Response('forbidden', { status: 403 });
  const update = await request.json().catch(() => null);
  if (!update) return new Response('ok');
  try {
    if (update.callback_query) await onCallback(env, update.callback_query);
    else if (update.message) await onMessage(env, update.message, origin);
  } catch (e) {
    console.error('telegram update failed', e);
  }
  return new Response('ok');
}

async function onCallback(env, cq) {
  const owner = await ownerChat(env);
  const chatId = cq.message?.chat?.id;
  if (!owner || String(chatId) !== String(owner)) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Not allowed' });
    return;
  }
  const [action, idStr, catStr] = String(cq.data || '').split(':');
  const tx = await db.getTransaction(env, Number(idStr));
  if (!tx) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'That transaction no longer exists' });
    return;
  }
  const edit = (text, reply_markup) =>
    tg(env, 'editMessageText', { chat_id: chatId, message_id: cq.message.message_id, text, parse_mode: 'HTML', reply_markup: reply_markup || { inline_keyboard: [] } });

  if (action === 'c') {
    const cat = await db.getCategory(env, Number(catStr));
    if (!cat) return tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Unknown category' });
    await db.categorise(env, tx.id, cat.id);
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: `Saved as ${cat.name}` });
    await edit(`✅ ${describe(env, tx)}\n→ ${cat.emoji || ''} <b>${escapeHtml(cat.name)}</b>`, { inline_keyboard: [[{ text: '✏️ Change', callback_data: `e:${tx.id}` }]] });
  } else if (action === 's') {
    const hour = Number(env.REMIND_HOUR || 19);
    const at = tomorrowAt(hour, db.tz(env));
    await db.updateTransaction(env, tx.id, { status: 'snoozed', remind_at: at.toISOString() });
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'OK, I’ll ask again tomorrow' });
    await edit(`⏰ ${describe(env, tx)}\n<i>I’ll ask you again tomorrow around ${String(hour).padStart(2, '0')}:00.</i>`, {
      inline_keyboard: [[{ text: 'Sort it now', callback_data: `e:${tx.id}` }]],
    });
  } else if (action === 'e') {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id });
    await edit(`${describe(env, tx)}\n\nWhat was this?`, await keyboardFor(env, tx));
  } else {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id });
  }
}

async function onMessage(env, msg, origin) {
  const text = (msg.text || '').trim();
  const chatId = msg.chat?.id;
  const owner = await ownerChat(env);

  // Linking: /start <code> from the link shown on the dashboard.
  const start = text.match(/^\/start(?:@\w+)?\s+(\S+)/);
  if (start) {
    const code = await db.getSetting(env, 'tg_link_code');
    if (code && safeEqual(start[1], code) && !env.TELEGRAM_CHAT_ID) {
      await db.setSetting(env, 'tg_chat_id', chatId);
      await db.setSetting(env, 'tg_link_code', null);
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        parse_mode: 'HTML',
        text: '👋 Linked! From now on I’ll ask you about each payment here.\n\nTry <code>/add 4.50 coffee</code> to test it, or /help for everything I can do.',
      });
    } else if (!owner || String(owner) !== String(chatId)) {
      await tg(env, 'sendMessage', { chat_id: chatId, text: 'This link has expired. Open the dashboard → Settings → Connect Telegram to get a new one.' });
    }
    return;
  }
  if (!owner || String(owner) !== String(chatId)) return; // ignore strangers

  // Replying to a question adds a note to that transaction.
  if (msg.reply_to_message && text && !text.startsWith('/')) {
    const row = await env.DB.prepare('SELECT id FROM transactions WHERE tg_message_id = ?').bind(msg.reply_to_message.message_id).first();
    if (row) {
      await db.updateTransaction(env, row.id, { note: text.slice(0, 500) });
      await sendText(env, '📝 Note saved.', { reply_to_message_id: msg.message_id });
      return;
    }
  }

  const [cmd, ...rest] = text.split(/\s+/);
  const command = (cmd || '').toLowerCase().replace(/@\w+$/, '');

  if (command === '/pending' || command === '/todo') {
    const list = await db.uncategorised(env, 15);
    if (!list.length) return sendText(env, '🎉 Nothing waiting — everything has a category.');
    const { count } = await db.countUncategorised(env);
    await sendText(env, `You have <b>${count}</b> to sort out${count > list.length ? ` (showing the oldest ${list.length})` : ''}:`);
    for (const tx of list) await askAbout(env, tx);
    return;
  }

  if (command === '/add') {
    // /add 12.50 lunch with Sam   or   /add +2500 salary
    const raw = rest.join(' ');
    const m = raw.match(/^([+-]?)\s*([€$£]?\s?\d[\d.,]*)\s*(.*)$/);
    const parsed = m && parseAmount(m[2], db.currency(env));
    if (!parsed) return sendText(env, 'Usage: <code>/add 12.50 lunch</code> for spending, <code>/add +2500 salary</code> for money in.');
    const id = await db.insertTransaction(env, {
      amount: parsed.amount,
      currency: parsed.currency,
      direction: m[1] === '+' ? 'in' : 'out',
      merchant: m[3] || null,
      source: 'manual',
    });
    return askAbout(env, await db.getTransaction(env, id));
  }

  if (command === '/month' || command === '/summary') {
    const month = currentMonth(db.tz(env));
    const [s] = await db.monthsSeries(env, month, 1);
    const { count } = await db.countUncategorised(env);
    const cur = db.currency(env);
    const lines = [
      `<b>${new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(month + '-01T00:00:00Z'))}</b>`,
      `Income: ${fmtMoney(s.income, cur)}`,
      `Spent: ${fmtMoney(s.spent, cur)}`,
      `Saved: ${fmtMoney(s.saved, cur)}`,
      `Left over: <b>${fmtMoney(s.left, cur)}</b>`,
    ];
    if (count) lines.push(`\n${count} still need a category — /pending`);
    if (origin) lines.push(`\n<a href="${origin}">Open dashboard</a>`);
    return sendText(env, lines.join('\n'));
  }

  return sendText(
    env,
    [
      '<b>What I can do</b>',
      '/pending — go through everything without a category',
      '/add 12.50 lunch — log a cash or other payment',
      '/add +2500 salary — log money coming in',
      '/month — this month so far',
      '',
      'Reply to any of my questions with text to add a note to it.',
    ].join('\n')
  );
}

// ---------- setup from the dashboard ----------

export async function setupTelegram(env, origin) {
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, error: 'Add the TELEGRAM_BOT_TOKEN secret first (see the setup guide).' };
  const me = await tg(env, 'getMe');
  if (!me.ok) return { ok: false, error: `Telegram rejected the bot token: ${me.description}` };
  const hook = await tg(env, 'setWebhook', {
    url: `${origin}/telegram/webhook`,
    secret_token: await webhookSecret(env),
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  });
  if (!hook.ok) return { ok: false, error: `Could not register the webhook: ${hook.description}` };
  await tg(env, 'setMyCommands', {
    commands: [
      { command: 'pending', description: 'Sort out uncategorised payments' },
      { command: 'add', description: 'Log a payment: /add 12.50 lunch' },
      { command: 'month', description: 'This month so far' },
      { command: 'help', description: 'What I can do' },
    ],
  });
  await db.setSetting(env, 'tg_bot_username', me.result.username);
  const linked = !!(await ownerChat(env));
  let link = null;
  if (!linked) {
    const code = randomToken(12);
    await db.setSetting(env, 'tg_link_code', code);
    link = `https://t.me/${me.result.username}?start=${code}`;
  }
  return { ok: true, username: me.result.username, linked, link };
}

export async function telegramStatus(env) {
  return {
    tokenSet: !!env.TELEGRAM_BOT_TOKEN,
    username: await db.getSetting(env, 'tg_bot_username'),
    linked: !!(await ownerChat(env)),
  };
}

// ---------- scheduled jobs ----------

export async function runReminders(env, origin) {
  const now = new Date();
  for (const tx of await db.dueReminders(env, now.toISOString())) await askAbout(env, tx, { reminder: true });

  // One gentle evening nudge if things have been waiting for more than a day.
  const hour = Number(env.REMIND_HOUR || 19);
  const today = localDate(now, db.tz(env));
  const localHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: db.tz(env), hour: '2-digit', hourCycle: 'h23' }).format(now));
  if (localHour === hour && (await db.getSetting(env, 'last_nudge')) !== today) {
    const old = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM transactions WHERE category_id IS NULL AND status = 'pending' AND created_at < ?`
    )
      .bind(new Date(now.getTime() - 20 * 3600e3).toISOString())
      .first();
    if (old.n > 0) {
      await sendText(env, `👀 ${old.n} payment${old.n === 1 ? '' : 's'} still need${old.n === 1 ? 's' : ''} a category. Send /pending to go through them${origin ? `, or <a href="${origin}">use the dashboard</a>` : ''}.`);
    }
    await db.setSetting(env, 'last_nudge', today);
  }
}
