// Revolut via Enable Banking (open banking / PSD2). Read-only access to your own account.
import * as db from './db.js';
import { askAbout, sendText } from './telegram.js';
import { matchBankLine } from './recurring.js';
import { b64url, b64urlString, localDate, randomToken, safeEqual } from './util.js';

const EB = 'https://api.enablebanking.com';

// ---------- auth: a short-lived JWT signed with your app's private key ----------

function pemToDer(pem) {
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(body);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function derLen(n) {
  if (n < 0x80) return [n];
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return [0x80 | bytes.length, ...bytes];
}

// Wraps an "RSA PRIVATE KEY" (PKCS#1) in the PKCS#8 envelope WebCrypto needs.
function pkcs1ToPkcs8(pkcs1) {
  const algId = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const version = [0x02, 0x01, 0x00];
  const octet = [0x04, ...derLen(pkcs1.length)];
  const inner = version.length + algId.length + octet.length + pkcs1.length;
  const out = new Uint8Array([0x30, ...derLen(inner), ...version, ...algId, ...octet, ...pkcs1]);
  return out;
}

let cachedKey = null;
async function signingKey(env) {
  if (cachedKey) return cachedKey;
  const pem = (env.EB_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!pem.includes('PRIVATE KEY')) throw new Error('EB_PRIVATE_KEY is missing or not a PEM private key');
  let der = pemToDer(pem);
  if (pem.includes('BEGIN RSA PRIVATE KEY')) der = pkcs1ToPkcs8(der);
  cachedKey = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  return cachedKey;
}

async function jwt(env) {
  if (!env.EB_APP_ID) throw new Error('EB_APP_ID is not set');
  const iat = Math.floor(Date.now() / 1000);
  const head = b64urlString(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: env.EB_APP_ID }));
  const body = b64urlString(JSON.stringify({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + 3600 }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await signingKey(env), new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

class BankError extends Error {
  constructor(status, body) {
    super(`Enable Banking ${status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
}

async function eb(env, path, { method = 'GET', body } = {}) {
  const r = await fetch((env.EB_API || EB) + path, {
    method,
    headers: { authorization: `Bearer ${await jwt(env)}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!r.ok) throw new BankError(r.status, data);
  return data;
}

export const bankConfigured = (env) => !!(env.EB_APP_ID && env.EB_PRIVATE_KEY);

// ---------- linking your account ----------

export async function startConnect(env, origin) {
  const country = env.BANK_COUNTRY || 'BE';
  const wanted = (env.BANK_NAME || 'Revolut').toLowerCase();
  const list = await eb(env, `/aspsps?country=${encodeURIComponent(country)}&psu_type=personal`);
  const aspsp = (list.aspsps || []).find((a) => a.name.toLowerCase() === wanted) || (list.aspsps || []).find((a) => a.name.toLowerCase().includes(wanted));
  if (!aspsp) throw new Error(`Could not find "${env.BANK_NAME || 'Revolut'}" for country ${country} in Enable Banking.`);
  const maxSeconds = Math.min(aspsp.maximum_consent_validity || 90 * 86400, 180 * 86400);
  const validUntil = new Date(Date.now() + maxSeconds * 1000 - 3600e3).toISOString();
  const state = randomToken(16);
  await db.setSetting(env, 'eb_state', state);
  await db.setSetting(env, 'eb_pending_valid_until', validUntil);
  const res = await eb(env, '/auth', {
    method: 'POST',
    body: {
      access: { valid_until: validUntil },
      aspsp: { name: aspsp.name, country: aspsp.country },
      state,
      redirect_url: `${origin}/bank/callback`,
      psu_type: 'personal',
    },
  });
  return res.url;
}

export async function finishConnect(env, { code, state }) {
  const expected = await db.getSetting(env, 'eb_state');
  if (!code || !expected || !safeEqual(state, expected)) throw new Error('This bank link is invalid or has already been used. Start again from Settings.');
  const s = await eb(env, '/sessions', { method: 'POST', body: { code } });
  const accounts = (s.accounts || []).map((a) => ({
    uid: a.uid,
    name: a.name || a.product || a.account_id?.iban || 'Account',
    iban: a.account_id?.iban || null,
    currency: a.currency || null,
  }));
  if (!accounts.length) throw new Error('The bank returned no accounts. Make sure you selected your account(s) when approving.');
  await db.setSetting(env, 'eb_session_id', s.session_id);
  await db.setSetting(env, 'eb_accounts', JSON.stringify(accounts));
  await db.setSetting(env, 'eb_valid_until', s.access?.valid_until || (await db.getSetting(env, 'eb_pending_valid_until')));
  await db.setSetting(env, 'eb_status', 'ok');
  await db.setSetting(env, 'eb_state', null);
  if (!(await db.getSetting(env, 'eb_since'))) {
    // First link: bring in this month so far, without a question for each one.
    await db.setSetting(env, 'eb_since', localDate(new Date(), db.tz(env)).slice(0, 7) + '-01');
    await db.setSetting(env, 'eb_initial', '1');
  }
  return accounts;
}

export async function bankStatus(env) {
  return {
    configured: bankConfigured(env),
    connected: !!(await db.getSetting(env, 'eb_session_id')),
    status: await db.getSetting(env, 'eb_status'),
    validUntil: await db.getSetting(env, 'eb_valid_until'),
    lastSync: await db.getSetting(env, 'eb_last_sync'),
    lastError: await db.getSetting(env, 'eb_last_error'),
    accounts: JSON.parse((await db.getSetting(env, 'eb_accounts')) || '[]'),
  };
}

// ---------- syncing ----------

function readTx(uid, t) {
  if (t.status && t.status !== 'BOOK') return null; // pending card payments come back later as booked
  const amount = Math.abs(parseFloat(t.transaction_amount?.amount));
  if (!Number.isFinite(amount) || amount === 0) return null;
  const direction = t.credit_debit_indicator === 'CRDT' ? 'in' : 'out';
  const date = (t.booking_date || t.value_date || t.transaction_date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const party = direction === 'out' ? t.creditor?.name : t.debtor?.name;
  const remit = Array.isArray(t.remittance_information) ? t.remittance_information.join(' ') : t.remittance_information;
  const merchant = (party || remit || '').trim().slice(0, 120) || null;
  const id = t.entry_reference || t.transaction_id || `${date}|${amount}|${direction}|${merchant}`;
  return { ref: `${uid}:${id}`, amount, direction, date, merchant, currency: t.transaction_amount?.currency || 'EUR' };
}

export async function syncBank(env, { manual = false } = {}) {
  if (!bankConfigured(env)) return { skipped: 'not configured' };
  const accounts = JSON.parse((await db.getSetting(env, 'eb_accounts')) || '[]');
  if (!accounts.length) return { skipped: 'not connected' };

  const lastSyncDate = await db.getSetting(env, 'eb_last_date');
  const since = lastSyncDate
    ? new Date(Date.parse(lastSyncDate + 'T00:00:00Z') - 5 * 86400e3).toISOString().slice(0, 10)
    : (await db.getSetting(env, 'eb_since')) || localDate(new Date(), db.tz(env)).slice(0, 7) + '-01';
  const initial = (await db.getSetting(env, 'eb_initial')) === '1';

  const fresh = [];
  let matched = 0;
  try {
    for (const acc of accounts) {
      let key = null;
      let pages = 0;
      do {
        const q = new URLSearchParams({ date_from: since });
        if (key) q.set('continuation_key', key);
        const page = await eb(env, `/accounts/${encodeURIComponent(acc.uid)}/transactions?${q}`);
        for (const raw of page.transactions || []) {
          const t = readTx(acc.uid, raw);
          if (!t || (await db.bankRefExists(env, t.ref))) continue;
          const phone = await db.findUnmatched(env, { amount: t.amount, direction: t.direction, local_date: t.date });
          if (phone) {
            await db.updateTransaction(env, phone.id, { bank_ref: t.ref, merchant: phone.merchant || t.merchant });
            matched++;
            continue;
          }
          if (await matchBankLine(env, t)) {
            matched++;
            continue;
          }
          const id = await db.insertTransaction(env, {
            occurred_at: `${t.date}T12:00:00.000Z`,
            local_date: t.date,
            amount: t.amount,
            direction: t.direction,
            currency: t.currency,
            merchant: t.merchant,
            source: 'bank',
            bank_ref: t.ref,
          });
          fresh.push(id);
        }
        key = page.continuation_key || null;
      } while (key && ++pages < 20);
    }
  } catch (e) {
    await db.setSetting(env, 'eb_last_error', `${new Date().toISOString()} ${e.message}`.slice(0, 500));
    const expired = e.status === 401 || /EXPIRED_SESSION|SESSION_EXPIRED|invalid session/i.test(JSON.stringify(e.body || ''));
    if (expired) {
      await db.setSetting(env, 'eb_status', 'expired');
      await warnOnce(env, 'expired', '⚠️ Your Revolut connection has expired. Open the dashboard → Settings → <b>Reconnect Revolut</b> so I can keep seeing your payments.');
    }
    if (e.status === 429) return { error: 'rate limited by the bank — will try again in 6 hours', fresh: fresh.length, matched };
    if (manual) throw e;
    return { error: e.message, fresh: fresh.length, matched };
  }

  await db.setSetting(env, 'eb_last_sync', new Date().toISOString());
  await db.setSetting(env, 'eb_last_date', localDate(new Date(), db.tz(env)));
  await db.setSetting(env, 'eb_last_error', null);
  await db.setSetting(env, 'eb_status', 'ok');

  if (initial) {
    await db.setSetting(env, 'eb_initial', null);
    if (fresh.length) {
      await sendText(env, `🏦 Revolut is connected. I brought in <b>${fresh.length}</b> payment${fresh.length === 1 ? '' : 's'} from this month. Send /pending to sort them here, or use the dashboard.`);
    }
  } else if (fresh.length > 8) {
    await sendText(env, `🏦 ${fresh.length} new Revolut payments came in. Send /pending to go through them.`);
  } else {
    for (const id of fresh) await askAbout(env, await db.getTransaction(env, id));
  }

  await checkExpiry(env);
  return { fresh: fresh.length, matched };
}

async function warnOnce(env, kind, text) {
  const today = localDate(new Date(), db.tz(env));
  const key = `warned_${kind}`;
  if ((await db.getSetting(env, key)) === today) return;
  await db.setSetting(env, key, today);
  await sendText(env, text);
}

async function checkExpiry(env) {
  const until = await db.getSetting(env, 'eb_valid_until');
  if (!until) return;
  const days = Math.floor((Date.parse(until) - Date.now()) / 86400e3);
  if (days <= 7) {
    await warnOnce(env, 'expiry', `🔑 Your Revolut connection runs out in ${Math.max(days, 0)} day${days === 1 ? '' : 's'}. Open the dashboard → Settings → <b>Reconnect Revolut</b> to renew it (it takes a minute).`);
  }
}
