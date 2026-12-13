// Small helpers shared across the worker.

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

export function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      ...headers,
    },
  });
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function randomToken(bytes = 24) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return b64url(a);
}

export function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlString(str) {
  return b64url(new TextEncoder().encode(str));
}

export async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function safeEqual(a, b) {
  a = String(a ?? '');
  b = String(b ?? '');
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export function parseCookies(header) {
  const out = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- time zone helpers ----------

export function localParts(date, tz) {
  const dtf = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

function tzOffsetMinutes(date, tz) {
  const p = localParts(date, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

export function zonedToUtc(y, m, d, h, mi, tz) {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const off = tzOffsetMinutes(new Date(guess), tz);
  return new Date(guess - off * 60000);
}

/** The next day at `hour`:00 local time. */
export function tomorrowAt(hour, tz, now = new Date()) {
  const p = localParts(now, tz);
  const next = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
  return zonedToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), hour, 0, tz);
}

export function localDate(date, tz) {
  const p = localParts(date, tz);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

export function currentMonth(tz, now = new Date()) {
  return localDate(now, tz).slice(0, 7);
}

export function shiftMonth(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function isMonth(s) {
  return typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}

// ---------- money ----------

const CURRENCY_SYMBOLS = { '€': 'EUR', '$': 'USD', '£': 'GBP', 'CHF': 'CHF', 'zł': 'PLN', 'kr': 'SEK' };

/**
 * Turns whatever the iPhone sends ("€12.50", "12,50 €", "1.234,56", 12.5) into
 * { amount, currency }. Returns null when no number is found.
 */
export function parseAmount(input, fallbackCurrency = 'EUR') {
  if (input == null) return null;
  if (typeof input === 'number') return Number.isFinite(input) && input !== 0 ? { amount: Math.abs(input), currency: fallbackCurrency } : null;
  const s = String(input);
  let currency = fallbackCurrency;
  const code = s.match(/\b(EUR|USD|GBP|CHF|PLN|SEK|NOK|DKK|CZK|HUF|RON)\b/i);
  if (code) currency = code[1].toUpperCase();
  else for (const [sym, c] of Object.entries(CURRENCY_SYMBOLS)) if (s.includes(sym)) { currency = c; break; }
  const m = s.match(/-?\d[\d.,\s  ']*/);
  if (!m) return null;
  let num = m[0].replace(/[\s  ']/g, '').replace(/[.,]$/, '');
  num = normaliseNumber(num);
  const amount = Math.abs(parseFloat(num));
  if (!Number.isFinite(amount) || amount === 0) return null;
  return { amount: Math.round(amount * 100) / 100, currency };
}

// "1.234,56" / "1,234.56" / "12,50" / "12.5" / "1.234" -> "1234.56" etc.
function normaliseNumber(num) {
  const commas = (num.match(/,/g) || []).length;
  const dots = (num.match(/\./g) || []).length;
  if (commas && dots) {
    return num.lastIndexOf(',') > num.lastIndexOf('.') ? num.replace(/\./g, '').replace(',', '.') : num.replace(/,/g, '');
  }
  const sep = commas ? ',' : dots ? '.' : null;
  if (!sep) return num;
  const count = commas || dots;
  const decimals = num.length - num.lastIndexOf(sep) - 1;
  if (count > 1 || decimals === 3) return num.split(sep).join(''); // thousands separators
  return num.replace(sep, '.');
}

/**
 * Best-effort reading of a phone notification such as
 * "You paid €4.20 at Starbucks" or "Received €50.00 from Anna".
 */
export function parseNotification(text, fallbackCurrency = 'EUR') {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const amt = s.match(/(?:[€$£]\s?-?\d[\d.,]*|-?\d[\d.,]*\s?(?:€|EUR|USD|GBP|\$|£))/i);
  if (!amt) return null;
  const parsed = parseAmount(amt[0], fallbackCurrency);
  if (!parsed) return null;
  const incoming = /\b(received|receive|got paid|refund|refunded|reçu|ontvangen|gestort|incoming|top[- ]?up)\b/i.test(s);
  let merchant = null;
  const after = s.slice(amt.index + amt[0].length);
  const mm = after.match(/\b(?:at|to|from|bij|van|à|chez|de|aan|bei)\s+(.+?)(?:[.!]|$| on | via | with )/i);
  if (mm) merchant = mm[1].trim();
  if (!merchant) {
    const before = s.slice(0, amt.index).replace(/\b(you|paid|payment|spent|card|revolut)\b[:\s]*/gi, '').trim();
    if (before && before.length < 60) merchant = before.replace(/[:\-–]+$/, '').trim() || null;
  }
  return { ...parsed, direction: incoming ? 'in' : 'out', merchant };
}

export function fmtMoney(n, currency = 'EUR') {
  try {
    return new Intl.NumberFormat('en-IE', { style: 'currency', currency }).format(n);
  } catch {
    return `${Number(n).toFixed(2)} ${currency}`;
  }
}

export function fmtLocalDateTime(iso, tz) {
  const d = new Date(iso);
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(d);
}

export function fmtLocalDay(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(Date.UTC(y, m - 1, d)));
}
