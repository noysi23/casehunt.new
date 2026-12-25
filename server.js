/**
 * CaseHunt: сервер крипто-пополнений (референс, Node 18+, без зависимостей).
 * Не проверен на живых API: перед запуском проверьте ответы toncenter/TronGrid на тестовом переводе.
 *
 * Монеты (совпадают с CH_COINS в index.html):
 *   ton       — TON на TON_ADDR, счёт опознаётся по комментарию (memo)
 *   usdt_ton  — USDT (jetton) на TON_ADDR, опознаётся по уникальной сумме
 *   usdt_trc  — USDT TRC-20 на TRON_ADDR, опознаётся по уникальной сумме
 * Уникальная сумма = сумма + от 0.0001 до 0.0099, клиент должен отправить её до последнего знака.
 *
 *   stars     — Telegram Stars (XTR): ссылка на счёт от бота, подтверждение приходит на вебхук /tg/webhook (ставится сам)
 *               ENV: STARS_PER_GRAM (по умолчанию 71.3, как в странице), SUPPORT_CONTACT (для ответа на /paysupport)
 *   cb_usdt / cb_ton — счёт в Crypto Bot (Crypto Pay API), оплата внутри Telegram, адрес не нужен
 *
 * ENV: TON_ADDR, TRON_ADDR, PORT, GRAM_USD (курс 1 Gram в USD), TONCENTER_KEY (необязательно),
 *      CRYPTOPAY_TOKEN (токен из @CryptoBot → Crypto Pay → Create App), BOT_TOKEN (проверка initData)
 *
 * ВЫПЛАТЫ (Crypto Pay transfer): POST /payout { id, gram, asset: 'USDT'|'TON', initData }.
 *   Деньги уходят игроку в Crypto Bot на его Telegram ID. В приложении Crypto Pay должна быть включена опция «Transfers».
 *   Безопасность: выплата возможна только в пределах СЕРВЕРНОГО лимита игрока = подтверждённые пополнения минус уже выплаченное.
 *   Баланс из браузера серверу не доверяется, иначе любой накрутит себе сумму из консоли и выведет ваши деньги.
 *   ENV: PAYOUT_MIN (по умолчанию 1 Gram), PAYOUT_MAX (по умолчанию 100 Gram за раз), PAYOUT_DAY_MAX (по умолчанию 300 Gram на игрока в сутки).
 *   Токен Crypto Pay хранится ТОЛЬКО в переменной окружения CRYPTOPAY_TOKEN, не в коде и не в странице.
 *
 * ИГРОКИ И БАЗА ДАННЫХ (db.js, SQLite в DATA_DIR/casehunt.db, нужен Node 22.13+):
 *   POST /api/auth  { initData, rev? }       проверяет подпись Telegram, создаёт или обновляет игрока (имя, фамилия, аватар), отдаёт сохранение
 *   POST /api/save  { initData, rev, data }  сохраняет прогресс; если на сервере версия новее (игра на другом устройстве), вернёт 409 и актуальное сохранение
 *   GET  /admin/stats?key=ADMIN_KEY          сколько игроков и последние 50 (только если задан ADMIN_KEY)
 *   GET  /tonconnect-manifest.json           манифест TON Connect с адресом этого сайта (или PUBLIC_URL)
 *   Всё остальное отдаётся как сайт из папки public/ (web.js).
 *   ENV: BOT_TOKEN (обязателен для входа через Telegram), ADMIN_KEY, PUBLIC_URL, PUBLIC_DIR, AUTH_MAX_AGE (сек, по умолчанию 7 суток)
 *
 * ВАЖНО: баланс игрока должен храниться на сервере. Сейчас клиент сам зачисляет у себя после state=done,
 * это подделывается. В боевой версии сервер ведёт баланс, а клиент только показывает его.
 */
const http = require('http'), crypto = require('crypto');
const TON_ADDR = process.env.TON_ADDR, TRON_ADDR = process.env.TRON_ADDR, PORT = process.env.PORT || 8788;
const GRAM_USD = Number(process.env.GRAM_USD || 1.07);
const USDT_TRON = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const USDT_TON = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
/* перевод TON опознаётся по уникальному комментарию, поэтому опоздавшую оплату тоже можно безопасно зачислить */
const LATE_MS = 7 * 86400e3;
const botToken = () => (process.env.BOT_TOKEN || '').trim();
const TTL = 15 * 60e3, NEED = { ton: 1, usdt_ton: 1, usdt_trc: 19, cb_usdt: 1, cb_ton: 1, stars: 1 };
const STARS_PER_GRAM = Number(process.env.STARS_PER_GRAM || 71.3);
const STARS_MIN = 10;
/* бонус 5% ко всем пополнениям; та же формула на странице (chDone) */
const withBonus = gram => { const bonus = Math.round(gram * 0.05 * 100) / 100; return { bonus, total: Math.round((gram + bonus) * 100) / 100 }; };
const WHEEL_COOLDOWN = 48 * 60 * 60 * 1000;
const WHEEL_PRIZES = [
  { id: 'rose', name: 'Роза', em: '🌹', price: 0.1, kind: 'gift', weight: 28, slot: 0 },
  { id: 'heart', name: 'Сердце', em: '❤️', price: 0.15, kind: 'gift', weight: 24, slot: 1 },
  { id: 'bear', name: 'Мишка', em: '🧸', price: 0.2, kind: 'gift', weight: 18, slot: 2 },
  { id: 'present', name: 'Подарок', em: '🎁', price: 0.3, kind: 'gift', weight: 14, slot: 3 },
  { id: 'cake', name: 'Торт', em: '🎂', price: 0.5, kind: 'gift', weight: 10, slot: 4 },
  { id: 'instant-ramen', name: 'Instant Ramen', em: '🍜', price: 4.18, kind: 'telegram-gift', weight: 3, slot: 5 },
  { id: 'vice-cream', name: 'Vice Cream', em: '🍨', price: 4.2, kind: 'telegram-gift', weight: 3, slot: 6 },
  { id: 'pool-float', name: 'Pool Float', em: '🛟', price: 4.2, kind: 'telegram-gift', weight: 3, slot: 7 },
  { id: 'xmas-stocking', name: 'Xmas Stocking', em: '🧦', price: 4.19, kind: 'telegram-gift', weight: 2, slot: 8 },
  { id: 'whip-cupcake', name: 'Whip Cupcake', em: '🧁', price: 4.3, kind: 'telegram-gift', weight: 2, slot: 9 },
  { id: 'candy-cane', name: 'Candy Cane', em: '🍬', price: 4.28, kind: 'telegram-gift', weight: 2, slot: 10 },
  { id: 'snake-box', name: 'Snake Box', em: '📦', price: 4.39, kind: 'telegram-gift', weight: 2, slot: 11 },
  { id: 'mirage-lamp', name: 'Mirage Lamp', em: '🏜️', price: 4.4, kind: 'telegram-gift', weight: 2, slot: 12 },
  { id: 'ice-cream', name: 'Ice Cream', em: '🍦', price: 4.47, kind: 'telegram-gift', weight: 2, slot: 13 },
  { id: 'happy-brownie', name: 'Happy Brownie', em: '🍫', price: 4.52, kind: 'telegram-gift', weight: 2, slot: 14 }
];
function pickWheelPrize() {
  const total = WHEEL_PRIZES.reduce((n, p) => n + p.weight, 0);
  let r = crypto.randomInt(total);
  const p = WHEEL_PRIZES.find(x => (r -= x.weight) < 0);
  const { weight, ...prize } = p;
  return prize;
}
const CP_TOKEN = process.env.CRYPTOPAY_TOKEN, CP_API = process.env.CRYPTOPAY_API || 'https://pay.crypt.bot/api'; // тест: https://testnet-pay.crypt.bot/api
const cp = (m, q) => fetch(`${CP_API}/${m}?` + new URLSearchParams(q || {}), { headers: { 'Crypto-Pay-API-Token': CP_TOKEN } }).then(r => r.json());
const fs = require('fs'), path = require('path');
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname, STATE = path.join(DATA_DIR, 'state.json');
/* на Railway данные переживают деплой, только если DATA_DIR лежит внутри подключённого Volume; вне Railway неизвестно (null) */
const VOLUME = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const PERSISTENT = !process.env.RAILWAY_ENVIRONMENT_ID ? null
  : !!VOLUME && !path.relative(VOLUME, DATA_DIR).startsWith('..') && !path.isAbsolute(path.relative(VOLUME, DATA_DIR));
if (PERSISTENT === false) console.error('ВНИМАНИЕ: DATA_DIR не на Railway Volume, база и платежи пропадут при следующем деплое');
let db;
try { db = require('./db').open(DATA_DIR); }
catch (e) { console.error('База не открылась: нужен Node 22.13 или новее (node:sqlite) и доступная для записи папка DATA_DIR.', e.message); process.exit(1); }
const webServe = require('./web').create({
  root: process.env.PUBLIC_DIR || path.join(__dirname, 'public'),
  bundlesDir: process.env.BUNDLES_DIR || path.join(__dirname, 'bundles'),
  /* в страницу подставляется скрипт Telegram, а при настроенных платежах ещё и адрес этого же сервера вместо демо-режима */
  indexTransform: html => {
    html = html.replace('<head>', '<head><script src="https://telegram.org/js/telegram-web-app.js"></script>');
    html = html.replace("var CH_ENDPOINT='';", 'var CH_ENDPOINT=location.origin;');
    return html;
  },
});
const inv = new Map(), usedTx = new Set();
const ledger = new Map(), payouts = new Map(); // uid -> { dep, paid, day: { d, sum } }
/* состояние хранится на диске: без этого перезапуск сервера теряет оплаченные счета и лимиты выплат */
try {
  const d = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  (d.inv || []).forEach(o => inv.set(o.id, o)); (d.used || []).forEach(h => usedTx.add(h));
  (d.ledger || []).forEach(([k, v]) => ledger.set(k, v)); (d.payouts || []).forEach(o => payouts.set(o.id, o));
  console.log('state loaded:', inv.size, 'invoices');
} catch (e) {
  if (e.code === 'ENOENT') console.log('state: empty start');
  else { /* повреждённый файл не затираем: откладываем копию для восстановления */
    console.error('state: файл не читается, сохраняю копию', e.message);
    fs.copyFileSync(STATE, STATE + '.corrupt-' + Date.now());
  }
}
let dirty = false;
const touch = () => { dirty = true; };
function flush() {
  if (!dirty) return; dirty = false;
  try {
    const tmp = STATE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ inv: [...inv.values()], used: [...usedTx], ledger: [...ledger.entries()], payouts: [...payouts.values()] }));
    fs.renameSync(tmp, STATE);
  } catch (e) { console.error('state save failed', e.message); dirty = true; }
}
setInterval(flush, 2000);
/* при остановке сервиса (новый деплой) успеваем записать платёжное состояние и закрыть базу */
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { flush(); try { db.close(); } catch (e) {} process.exit(0); });
const PAYOUT_MIN = Number(process.env.PAYOUT_MIN || 1), PAYOUT_MAX = Number(process.env.PAYOUT_MAX || 100), PAYOUT_DAY_MAX = Number(process.env.PAYOUT_DAY_MAX || 300);
const led = uid => { let l = ledger.get(uid); if (!l) ledger.set(uid, l = { dep: 0, paid: 0, day: { d: '', sum: 0 } }); return l; };
const credit = i => {
  touch();
  if (i.uid && !i.credited) {
    const { bonus, total } = withBonus(i.gram);
    db.creditBalance(i.uid, total, 'deposit:' + i.id); i.credited = true;
    i.bonus = bonus; i.creditedGram = total; led(i.uid).dep += total; flush();
    console.log('deposit credited', i.id, i.gram, '+5% bonus', bonus);
  }
};
const get = async (u, h) => {
  const r = await fetch(u, { headers: h || {}, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(new URL(u).host + ' HTTP ' + r.status);
  return r.json();
};
const tcH = process.env.TONCENTER_KEY ? { 'X-API-Key': process.env.TONCENTER_KEY } : {};

async function create(id, coin, gram, stars) {
  /* звёзды считаются в штуках: пересчёт через Gram с округлением менял бы цену (12 ★ превратились бы в 13) */
  if (coin === 'stars') {
    const n = Number.isInteger(stars) ? stars : Math.ceil(gram * STARS_PER_GRAM - 1e-6);
    if (!(n >= STARS_MIN && n <= 100000)) return null;       // 100000 — предел Telegram на один счёт
    const g = Math.round((Number.isInteger(stars) ? n / STARS_PER_GRAM : gram) * 100) / 100;
    const body = { title: 'CaseHunt', description: 'Пополнение баланса на ' + g + ' Gram', payload: id, currency: 'XTR', prices: [{ label: g + ' Gram', amount: n }] };
    const r = await tg('createInvoiceLink', body).catch(() => tg('createInvoiceLink', body));   // разовый сбой сети не должен доходить до игрока
    if (!r.ok) throw new Error('createInvoiceLink: ' + r.description);
    return { id, coin, gram: g, amount: n, url: r.result, state: 'wait', conf: 0, need: 1, expires: Date.now() + TTL };
  }
  if (!NEED[coin] || !(gram >= (coin === 'ton' ? 5 : 1) && gram <= 5000)) return null;
  if (coin === 'ton' && !TON_ADDR) return null;
  if (coin.startsWith('cb_')) {
    if (!CP_TOKEN) return null;
    const asset = coin === 'cb_ton' ? 'TON' : 'USDT', amount = asset === 'TON' ? gram : Math.ceil(gram * GRAM_USD * 100) / 100;
    const r = await cp('createInvoice', { asset, amount: String(amount), description: 'CaseHunt: пополнение', payload: id, expires_in: String(TTL / 1000), allow_comments: 'false', allow_anonymous: 'false' });
    if (!r.ok) return null;
    return { id, coin, gram, amount, url: r.result.bot_invoice_url, invoiceId: r.result.invoice_id, state: 'wait', conf: 0, need: 1, expires: Date.now() + TTL };
  }
  let memo;
  do { memo = String(10000000 + crypto.randomInt(89999999)); } while ([...inv.values()].some(i => i.memo === memo));
  let amount = coin === 'ton' ? gram : gram * GRAM_USD;
  const dec = coin === 'ton' ? 3 : 2;
  amount = Math.ceil(amount * 10 ** dec) / 10 ** dec;
  if (coin !== 'ton') { // уникальная добавка, чтобы отличать счета на одном адресе
    do { amount = Math.round((Math.ceil(gram * GRAM_USD * 100) / 100 + crypto.randomInt(1, 100) / 10000) * 1e4) / 1e4; }
    while ([...inv.values()].some(i => i.coin === coin && i.state === 'wait' && i.amount === amount));
  }
  const addr = coin === 'usdt_trc' ? TRON_ADDR : TON_ADDR;
  return { id, coin, gram, amount, memo, addr, state: 'wait', conf: 0, need: NEED[coin], expires: Date.now() + TTL };
}

/* входящие переводы: нормализуем в { hash, amount, comment, conf } */
async function incoming(coin, since) {
  if (coin === 'ton') {
    /* читаем все операции с момента самого старого открытого счёта, а не только последние 50 */
    const all = [];
    for (let page = 0; page < 20; page++) {
      const r = await get(`https://toncenter.com/api/v3/transactions?account=${encodeURIComponent(TON_ADDR)}&start_utime=${since}&limit=100&offset=${page * 100}&sort=desc`, tcH);
      if (!Array.isArray(r.transactions)) throw new Error('toncenter: unexpected response');
      all.push(...r.transactions);
      if (r.transactions.length < 100) break;
    }
    /* bounced, а также прерванная транзакция с bounce = деньги вернулись отправителю, зачислять нельзя */
    return all.filter(t => t.in_msg && t.in_msg.source && Number(t.in_msg.value) > 0 && !t.in_msg.bounced
      && !(t.in_msg.bounce && t.description && t.description.aborted)).map(t => ({
      hash: t.hash, amount: Number(t.in_msg.value) / 1e9,
      comment: (t.in_msg.message_content && t.in_msg.message_content.decoded && t.in_msg.message_content.decoded.comment) || '', conf: 1 }));
  }
  if (coin === 'usdt_ton') {
    const r = await get(`https://toncenter.com/api/v3/jetton/transfers?owner_address=${TON_ADDR}&direction=in&limit=50&sort=desc`, tcH);
    return (r.jetton_transfers || []).filter(t => !t.transaction_aborted).map(t => ({ hash: t.transaction_hash, amount: Number(t.amount) / 1e6, comment: '', conf: 1, master: t.jetton_master }));
  }
  const r = await get(`https://api.trongrid.io/v1/accounts/${TRON_ADDR}/transactions/trc20?only_to=true&only_confirmed=true&limit=50&contract_address=${USDT_TRON}`);
  return (r.data || []).map(t => ({ hash: t.transaction_id, amount: Number(t.value) / 1e6, comment: '', conf: 19 }));
}

/* счёт ещё ждёт перевод: открытый, либо TON-счёт, просроченный не более LATE_MS назад */
const payable = i => !i.invoiceId && i.coin !== 'stars' && (i.state === 'wait' || (i.coin === 'ton' && i.state === 'exp' && Date.now() - i.expires < LATE_MS));

async function scan() {
  const cbs = [...inv.values()].filter(i => i.invoiceId && i.state === 'wait');
  if (cbs.length) try {
    const r = await cp('getInvoices', { invoice_ids: cbs.map(i => i.invoiceId).join(',') }), items = Array.isArray(r.result) ? r.result : (r.result && r.result.items) || [];
    for (const it of items) { const i = cbs.find(x => x.invoiceId === it.invoice_id); if (i && it.status === 'paid' && !usedTx.has('cb' + it.invoice_id)) { usedTx.add('cb' + it.invoice_id); i.state = 'done'; credit(i); } }
  } catch (e) {}
  const live = [...inv.values()].filter(payable);
  for (const coin of Object.keys(NEED)) {
    const list = live.filter(i => i.coin === coin); if (!list.length) continue;
    const since = Math.floor((Math.min(...list.map(i => i.expires)) - TTL) / 1000) - 60;
    let tx; try { tx = await incoming(coin, since); } catch (e) { console.error('scan', coin, e.message); continue; }
    for (const t of tx) {
      if (usedTx.has(t.hash)) continue;
      const i = list.find(x => payable(x) && (coin === 'ton' ? t.comment === x.memo && t.amount >= x.amount - 0.0005 : Math.abs(t.amount - x.amount) < 0.00005));
      if (!i) continue;
      usedTx.add(t.hash); i.tx = t.hash; i.conf = t.conf; i.state = t.conf >= i.need ? 'done' : 'conf';
      if (i.state === 'done') credit(i);
    }
  }
  for (const i of inv.values()) if (i.state === 'wait' && Date.now() > i.expires) i.state = 'exp';
}
let scanning = false;
setInterval(() => {
  if (scanning) return; scanning = true;
  scan().then(touch, e => console.error('scan', e && e.message)).finally(() => { scanning = false; });
}, Number(process.env.SCAN_MS || 8000));

/* проверка подписи initData Telegram WebApp (нужна BOT_TOKEN) и срока давности auth_date: перехваченная строка не работает вечно */
function tgVerify(initData, maxAge) {
  const token = botToken();
  if (!token || typeof initData !== 'string' || !initData || initData.length > 8192) return null;
  const p = new URLSearchParams(initData), h = p.get('hash');
  if (!h || !/^[0-9a-f]{64}$/i.test(h)) return null;
  p.delete('hash');
  const s = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
  const k = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const calc = crypto.createHmac('sha256', k).update(s).digest(), got = Buffer.from(h, 'hex');
  if (!crypto.timingSafeEqual(calc, got)) return null;
  const age = Date.now() / 1000 - Number(p.get('auth_date') || 0);
  if (!(age >= -300 && age <= maxAge)) return null;
  try { const u = JSON.parse(p.get('user')); return u && Number.isSafeInteger(u.id) && u.id > 0 ? u : null; } catch (e) { return null; }
}
function user(initData, strict, maxAge = 86400) {
  if (!botToken()) return strict ? null : { id: 0 };
  return tgVerify(initData, maxAge);
}

/* ---------- Telegram Stars ---------- */
/* PUBLIC_URL учитывается, только если это настоящий адрес: иначе ломаются манифест кошелька и вебхук */
const publicUrl = () => { const v = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, ''); return /^https?:\/\/[^\s/]+\.[^\s]+$|^https?:\/\/localhost/.test(v) ? v : ''; };
const tg = async (method, body) => (await fetch(`https://api.telegram.org/bot${botToken()}/${method}`,
  { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(10000) })).json();
const hookSecret = () => crypto.createHmac('sha256', botToken()).update('casehunt-webhook').digest('hex');
let starsStatus = 'off', starsRetry;
async function setupStars() {
  clearTimeout(starsRetry);
  /* вебхук ставится только на Railway, чтобы локальный запуск не перехватил платежи боевого бота */
  const origin = publicUrl() || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN : '');
  if (!botToken() || !process.env.RAILWAY_ENVIRONMENT_ID || !origin.startsWith('https://')) return;
  try {
    const url = origin + '/tg/webhook', info = await tg('getWebhookInfo');
    if (!info.ok) throw new Error(info.description);
    if (info.result.url && new URL(info.result.url).host !== new URL(url).host) {
      starsStatus = 'webhook_busy';
      return console.error('Stars выключены: у бота уже есть вебхук на другом сервере', new URL(info.result.url).host);
    }
    const r = await tg('setWebhook', { url, secret_token: hookSecret(), allowed_updates: ['message', 'pre_checkout_query'] });
    if (!r.ok) throw new Error(r.description);
    starsStatus = 'ok'; console.log('Stars: вебхук установлен', url);
  } catch (e) { starsStatus = 'failed'; console.error('Stars: вебхук не установлен, повтор через минуту', e.message); starsRetry = setTimeout(setupStars, 60000).unref(); }
}
setupStars();

const starsInvoice = (payload, from, p) => {
  const i = inv.get(payload);
  return i && i.coin === 'stars' && from && i.uid === from.id && p.currency === 'XTR' && p.total_amount === i.amount ? i : null;
};
async function telegramUpdate(u) {
  const q = u.pre_checkout_query, m = u.message;
  if (q) { /* Telegram ждёт ответ 10 секунд; отказ означает, что звёзды не списываются */
    const i = starsInvoice(q.invoice_payload, q.from, q), ok = !!i && !i.credited;
    await tg('answerPreCheckoutQuery', ok ? { pre_checkout_query_id: q.id, ok } : { pre_checkout_query_id: q.id, ok, error_message: 'Счёт устарел. Создайте новый в игре.' });
  } else if (m && m.successful_payment) {
    const p = m.successful_payment, i = starsInvoice(p.invoice_payload, m.from, p);
    if (!i) return console.error('Stars: оплата без счёта, нужна ручная проверка. charge', p.telegram_payment_charge_id, 'user', m.from && m.from.id, p.total_amount, 'XTR');
    /* ключ по номеру списания: повтор вебхука не удвоит баланс, а вторая оплата той же ссылки не пропадёт.
       В ledger (лимит крипто-выплат) звёзды не входят. */
    const { bonus, total } = withBonus(i.gram);
    db.creditBalance(i.uid, total, 'stars:' + p.telegram_payment_charge_id);
    i.state = 'done'; i.credited = true; i.tx = p.telegram_payment_charge_id; i.bonus = bonus; i.creditedGram = total; touch(); flush();
    console.log('stars credited', i.id, i.gram, '+5% bonus', bonus);
  } else if (m && /^\/paysupport\b/.test(m.text || '')) {
    await tg('sendMessage', { chat_id: m.chat.id, text: 'Вопросы по оплате: ' + (process.env.SUPPORT_CONTACT || 'напишите владельцу CaseHunt') + '. Укажите дату и сумму платежа.' });
  }
}

/* проверяем токен у самого Telegram; в лог и /health попадает только результат, не токен */
let botStatus = botToken() ? 'unchecked' : 'missing', botName = '';
async function checkBot() {
  if (!botToken()) return;
  try {
    const r = await (await fetch(`https://api.telegram.org/bot${botToken()}/getMe`, { signal: AbortSignal.timeout(10000) })).json();
    botStatus = r.ok ? 'ok' : r.error_code === 401 || r.error_code === 404 ? 'rejected' : 'unchecked';
    if (r.ok) botName = r.result.username;
    if (r.ok) console.log('BOT_TOKEN принят Telegram, бот @' + r.result.username);
    else console.error('BOT_TOKEN не принят Telegram, код', r.error_code);
  } catch (e) { console.error('BOT_TOKEN: Telegram недоступен, проверка пропущена'); }
}
checkBot();
if (!botToken()) console.error('Не задана BOT_TOKEN: вход и пополнение не работают');
if (!TON_ADDR) console.error('Не задана TON_ADDR: пополнение TON не работает');

/* ---------- игроки: вход из Telegram и сохранения в базе ---------- */
const API_MAX_AGE = Number(process.env.AUTH_MAX_AGE || 7 * 86400);
const lastSave = new Map();                                   // uid -> время последнего сохранения, защита от флуда
/* лишнее тело не копится в памяти: данные отбрасываются, а клиент получает честный ответ 413 */
const readBody = (req, limit) => new Promise((ok, no) => {
  let b = '', n = 0, over = false;
  req.on('data', d => { n += d.length; if (over) return; if (n > limit) { over = true; b = ''; } else b += d; });
  req.on('end', () => (over ? no(new Error('too large')) : ok(b))); req.on('error', no);
});
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const tgName = u => ((u.first_name || '') + ' ' + (u.last_name || '')).trim() || u.username || ('Игрок ' + u.id);
const tgPhoto = u => (typeof u.photo_url === 'string' && /^https:\/\/[^\s'"()<>]{5,480}$/.test(u.photo_url) ? u.photo_url : '');
const publicUser = u => ({ id: u.id, name: tgName(u).slice(0, 64), photo: tgPhoto(u) });
/* в сохранение, которое отдаётся клиенту: серверный баланс и отметка уже зачисленного счёта (чтобы не прибавить его второй раз) */
function withWallet(data, uid) {
  if (!data) return data;
  data.bal = db.getBalance(uid);
  const o = data.ch && inv.get(data.ch.id);
  if (o && o.uid === uid && o.credited) data.ch.st = 'done';
  if (Array.isArray(data.chp)) data.chp = data.chp.filter(h => { const x = h && inv.get(h.id); return !(x && x.uid === uid && x.credited); });
  return data;
}
function touchVerifiedUser(u) {
  db.touchUser({
    ...u,
    first_name: String(u.first_name || '').slice(0, 64),
    last_name: String(u.last_name || '').slice(0, 64),
    username: String(u.username || '').slice(0, 64),
    photo_url: tgPhoto(u)
  });
}

async function apiAuth(req, send) {
  const b = JSON.parse(await readBody(req, 1e4));
  if (!botToken()) return send(503, { error: 'no_bot_token' });
  const u = tgVerify(b.initData, API_MAX_AGE); if (!u) return send(401, { error: 'bad initData' });
  touchVerifiedUser(u);
  const sv = db.getSave(u.id), rev = Number.isInteger(b.rev) ? b.rev : -1, balance = db.getBalance(u.id);
  const savedData = sv ? withWallet(JSON.parse(sv.data), u.id) : null;
  send(200, { ok: true, user: publicUser(u), balance, save: !sv ? null : sv.rev === rev ? { rev: sv.rev, same: true } : { rev: sv.rev, data: savedData } });
}
async function apiSave(req, send) {
  const b = JSON.parse(await readBody(req, 2.5e6));
  if (!botToken()) return send(503, { error: 'no_bot_token' });
  const u = tgVerify(b.initData, API_MAX_AGE); if (!u) return send(401, { error: 'bad initData' });
  const d = b.data, rev = b.rev;
  if (!d || typeof d !== 'object' || Array.isArray(d) || !Number.isInteger(rev) || rev < 0) return send(400, { error: 'bad params' });
  if (Date.now() - (lastSave.get(u.id) || 0) < 300) return send(429, { error: 'slow down' });
  lastSave.set(u.id, Date.now()); if (lastSave.size > 5e4) lastSave.clear();
  touchVerifiedUser(u);
  const safeData = { ...d, bal: db.getBalance(u.id) };
  const r = db.putSave(u.id, rev, safeData);
  if (r.ok) return send(200, { ok: true, rev: r.rev });
  const currentData = r.current ? withWallet(JSON.parse(r.current.data), u.id) : null;
  send(409, { ok: false, conflict: true, save: r.current ? { rev: r.current.rev, data: currentData } : null });
}
const apiFail = send => e => { console.error('api', e && e.message); send(e && e.message === 'too large' ? 413 : 400, { error: 'bad request' }); };

function siteOrigin(req) {
  if (publicUrl()) return publicUrl();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  const proto = (req.headers['x-forwarded-proto'] || (/^localhost|^127\./.test(host) ? 'http' : 'https')).split(',')[0].trim();
  return proto + '://' + host;
}

http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Telegram-Init-Data');
  if (req.method === 'OPTIONS') return res.end();
  const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  const path0 = req.url.split('?')[0];
  if (req.method === 'POST' && path0 === '/api/auth') apiAuth(req, send).catch(apiFail(send));
  else if (req.method === 'POST' && path0 === '/api/save') apiSave(req, send).catch(apiFail(send));
  else if (req.method === 'GET' && path0 === '/admin/stats') {
    const key = new URL(req.url, 'http://x').searchParams.get('key') || req.headers['x-admin-key'] || '';
    if (!process.env.ADMIN_KEY || !safeEq(key, process.env.ADMIN_KEY)) return send(404, { error: 'not found' });
    send(200, db.stats());
  } else if (req.method === 'GET' && path0 === '/open') {   // из обычного браузера платить нельзя: ведём в бота
    if (!botName) return send(503, { error: 'no_bot' });
    res.writeHead(302, { Location: 'https://t.me/' + botName }); res.end();
  } else if (req.method === 'GET' && path0 === '/tonconnect-manifest.json') {
    const o = siteOrigin(req); send(200, { url: o, name: 'CaseHunt', iconUrl: o + '/icon-180.png' });
  } else if (req.method === 'POST' && path0 === '/tg/webhook') {
    if (!botToken() || !safeEq(req.headers['x-telegram-bot-api-secret-token'] || '', hookSecret())) return send(401, { error: 'unauthorized' });
    readBody(req, 1e5).then(b => telegramUpdate(JSON.parse(b))).then(() => send(200, { ok: true }),
      e => { console.error('webhook', e && e.message); send(500, { error: 'retry' }); });   // 500: Telegram пришлёт ещё раз
  } else if (req.method === 'POST' && req.url === '/deposit') {
    let b = ''; req.on('data', d => { b += d; if (b.length > 1e4) req.destroy(); });
    req.on('end', async () => {
      try {
        const { id, coin, gram, stars, initData } = JSON.parse(b);
        if (!botToken()) return send(503, { error: 'no_bot_token' });
        const u = user(initData, true, 7 * 86400);
        if (!u || !u.id) { console.error('deposit: initData отклонён,', initData ? 'подпись или срок не прошли проверку' : 'пустой (открыто не из Mini App)'); return send(401, { error: 'bad initData' }); }
        if (typeof id !== 'string' || !id) return send(400, { error: 'bad params' });
        if (coin === 'ton' && !TON_ADDR) return send(503, { error: 'no_ton_address' });
        /* после сбоя связи с Telegram не ждём минутного повтора: пробуем поставить вебхук прямо сейчас */
        if (coin === 'stars' && starsStatus !== 'ok') await setupStars();
        if (coin === 'stars' && starsStatus !== 'ok') return send(503, { error: 'no_stars' });
        touchVerifiedUser(u);
        if (inv.has(id)) { const o = inv.get(id); return send(o.uid === u.id ? 200 : 403, o.uid === u.id ? o : { error: 'forbidden' }); }
        const o = await create(id.slice(0, 40), coin, Number(gram), stars); if (!o) return send(400, { error: 'bad params' });
        o.uid = u.id; inv.set(o.id, o); touch(); flush(); send(200, o);   // счёт на диске до того, как игрок увидит адрес
      } catch (e) { console.error('deposit', e && e.message); send(400, { error: 'bad request' }); }
    });
  } else if (req.method === 'POST' && req.url === '/payout') {
    let b = ''; req.on('data', d => { b += d; if (b.length > 1e4) req.destroy(); });
    req.on('end', async () => {
      try {
        const { id, gram, asset, initData } = JSON.parse(b), u = user(initData, true);
        if (!u || !u.id) return send(401, { error: 'bad initData' });
        const pid = String(id || '').slice(0, 40), g = Math.floor(Number(gram) * 100) / 100;
        if (!pid || !CP_TOKEN || !['USDT', 'TON'].includes(asset)) return send(400, { error: 'bad params' });
        if (payouts.has(pid)) { const o = payouts.get(pid); return send(o.uid === u.id ? 200 : 403, o.uid === u.id ? o : { error: 'forbidden' }); }
        if (!(g >= PAYOUT_MIN && g <= PAYOUT_MAX)) return send(400, { error: 'limits', min: PAYOUT_MIN, max: PAYOUT_MAX });
        const l = led(u.id), day = new Date().toISOString().slice(0, 10);
        if (l.day.d !== day) l.day = { d: day, sum: 0 };
        if (g > l.dep - l.paid + 1e-9) return send(400, { error: 'limit', available: Math.max(0, l.dep - l.paid) });
        if (l.day.sum + g > PAYOUT_DAY_MAX) return send(400, { error: 'daily limit' });
        const amount = asset === 'TON' ? g : Math.floor(g * GRAM_USD * 100) / 100;
        if (!(amount > 0)) return send(400, { error: 'too small' });
        const o = { id: pid, uid: u.id, gram: g, asset, amount, state: 'queue' };
        payouts.set(pid, o); touch(); l.paid += g; l.day.sum += g;           // резерв до ответа Crypto Pay
        try {
          const r = await cp('transfer', { user_id: String(u.id), asset, amount: String(amount), spend_id: pid, comment: 'CaseHunt: выплата' });
          if (r.ok) o.state = 'done';
          else { o.state = 'fail'; o.error = (r.error && (r.error.name || r.error.code)) || 'transfer failed'; l.paid -= g; l.day.sum -= g; }
        } catch (e) { o.state = 'fail'; o.error = 'network'; l.paid -= g; l.day.sum -= g; }
        touch(); send(200, o);
      } catch (e) { send(400, { error: 'bad request' }); }
    });
  } else if (req.method === 'POST' && (path0 === '/wheel/status' || path0 === '/wheel/spin')) {
    let b = ''; req.on('data', d => { b += d; if (b.length > 1e4) req.destroy(); });
    req.on('end', () => {
      try {
        const body = JSON.parse(b), u = user(body.initData, true);
        if (!u || !u.id) return send(401, { error: 'bad initData' });
        touchVerifiedUser(u);
        const now = Date.now(), current = db.getWheel(u.id);
        if (path0 === '/wheel/status') {
          const nextSpinAt = current ? current.lastSpin + WHEEL_COOLDOWN : 0;
          return send(200, { ok: true, available: !current || now >= nextSpinAt, nextSpinAt, lastSpinId: current && current.spinId, lastPrize: current && current.prize });
        }
        const prize = pickWheelPrize(), spinId = crypto.randomBytes(16).toString('hex');
        const result = db.claimWheel(u.id, now, WHEEL_COOLDOWN, spinId, prize);
        if (!result.ok) return send(429, { error: 'cooldown', nextSpinAt: result.nextSpinAt });
        send(200, { ok: true, spinId: result.spinId, nextSpinAt: result.nextSpinAt, slot: prize.slot, prize, delivery: 'inventory' });
      } catch (e) { send(400, { error: 'bad request' }); }
    });
  } else if (req.method === 'POST' && req.url === '/me') {
    let b = ''; req.on('data', d => { b += d; if (b.length > 1e4) req.destroy(); });
    req.on('end', () => { try { const u = user(JSON.parse(b).initData, true); if (!u || !u.id) return send(401, { error: 'bad initData' }); const l = led(u.id); send(200, { balance: db.getBalance(u.id), available: Math.max(0, Math.round((l.dep - l.paid) * 100) / 100), min: PAYOUT_MIN, max: PAYOUT_MAX }); } catch (e) { send(400, { error: 'bad request' }); } });
  } else if (req.method === 'GET' && req.url.startsWith('/deposit/')) {
    const u = user(req.headers['x-telegram-init-data'], true, 7 * 86400);   // тот же срок, что и при создании счёта
    if (!u || !u.id) return send(401, { error: 'bad initData' });
    const o = inv.get(decodeURIComponent(req.url.split('/').pop()));
    if (!o || o.uid !== u.id) return send(404, { error: 'not found' });
    send(200, { state: o.state, conf: o.conf, need: o.need, balance: o.state === 'done' ? db.getBalance(u.id) : undefined });
  } else if (req.method === 'GET' && path0 === '/health') send(200, { ok: true, payments: { botToken: botStatus, tonAddress: !!TON_ADDR, stars: starsStatus }, storage: { persistent: PERSISTENT } });
  else if (req.method === 'GET' || req.method === 'HEAD') webServe(req, res);
  else send(404, { error: 'not found' });
}).listen(PORT, () => console.log('casehunt on', PORT));
