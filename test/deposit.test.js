const test = require('node:test'), assert = require('node:assert');
const { spawn } = require('child_process'), crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');

const TOKEN = '123456:test-token', PORT = 18000 + (process.pid % 1000), BASE = 'http://127.0.0.1:' + PORT;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-')), MOCK_TX = path.join(dir, 'tx.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let srv;

function initData(id, ageSec = 0, token = TOKEN) {
  const p = { auth_date: String(Math.floor(Date.now() / 1000) - ageSec), query_id: 'q', signature: 'sig', user: JSON.stringify({ id, first_name: 'T' }) };
  const s = Object.entries(p).map(([k, v]) => k + '=' + v).sort().join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  return new URLSearchParams({ ...p, hash: crypto.createHmac('sha256', key).update(s).digest('hex') }).toString();
}
async function start(env = {}) {
  srv = spawn(process.execPath, ['-r', './test/mock-net.js', 'server.js'], {
    cwd: path.join(__dirname, '..'), stdio: 'ignore',
    env: { PATH: process.env.PATH, PORT: String(PORT), DATA_DIR: dir, MOCK_TX, SCAN_MS: '100', BOT_TOKEN: TOKEN + '\n', TON_ADDR: 'UQtest', ...env },
  });
  for (let i = 0; i < 100; i++) { try { await fetch(BASE + '/health'); return; } catch (e) { await sleep(50); } }
  throw new Error('server did not start');
}
async function stop() { const done = new Promise(r => srv.once('exit', r)); srv.kill('SIGTERM'); await done; }
const post = async (url, body) => { const r = await fetch(BASE + url, { method: 'POST', body: JSON.stringify(body) }); return { s: r.status, j: await r.json() }; };
const status = async (id, data) => { const r = await fetch(BASE + '/deposit/' + id, { headers: { 'X-Telegram-Init-Data': data } }); return { s: r.status, j: await r.json() }; };
const transfer = (hash, comment, ton, extra = {}) => ({ hash, description: { aborted: false }, in_msg: { source: '0:aa', value: String(ton * 1e9), bounce: false, bounced: false, message_content: { decoded: { type: 'text_comment', comment } } }, ...extra });

test.after(async () => { await stop(); fs.rmSync(dir, { recursive: true, force: true }); });

test('invoice is created, paid and credited exactly once, and survives a restart', async () => {
  await start();
  const me = initData(1, 2 * 86400); // вход старше суток: статус должен проверяться, а не отвечать 401
  const inv = await post('/deposit', { id: 'a1', coin: 'ton', gram: 5, initData: me });
  assert.equal(inv.s, 200);
  assert.equal(inv.j.addr, 'UQtest');
  assert.equal(inv.j.amount, 5);
  assert.match(inv.j.memo, /^\d{8}$/);

  // чужой комментарий, недоплата и вернувшийся перевод не зачисляются
  const bounced = transfer('h0', inv.j.memo, 5, { description: { aborted: true } });
  bounced.in_msg.bounce = true;
  fs.writeFileSync(MOCK_TX, JSON.stringify([transfer('h1', 'nope', 5), transfer('h2', inv.j.memo, 4), bounced]));
  await sleep(500);
  assert.equal((await status('a1', me)).j.state, 'wait');

  // подходящий перевод лежит на второй странице
  const noise = Array.from({ length: 120 }, (_, n) => transfer('n' + n, 'x', 1));
  fs.writeFileSync(MOCK_TX, JSON.stringify([...noise, transfer('h3', inv.j.memo, 5)]));
  await sleep(500);
  const paid = await status('a1', me);
  assert.equal(paid.j.state, 'done');
  assert.equal(paid.j.balance, 5.25); // +5% бонус
  assert.equal((await status('a1', initData(2))).s, 404);

  await stop(); await start();
  await sleep(400);
  assert.equal((await status('a1', me)).j.balance, 5.25);
  const auth = await post('/api/auth', { initData: me });
  assert.equal(auth.j.balance, 5.25);
});

test('a transfer arriving after the invoice expired is still credited', async () => {
  const me = initData(3);
  const inv = await post('/deposit', { id: 'late1', coin: 'ton', gram: 7, initData: me });
  await stop();
  const file = path.join(dir, 'state.json'), state = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(state.inv.find(i => i.id === 'late1'), { expires: Date.now() - 3600e3, state: 'exp' });
  fs.writeFileSync(file, JSON.stringify(state));
  fs.writeFileSync(MOCK_TX, JSON.stringify([transfer('h9', inv.j.memo, 7)]));
  await start();
  await sleep(500);
  assert.equal((await status('late1', me)).j.balance, 7.35);
});

test('rejects bad logins and reports missing configuration', async () => {
  const bad = await post('/deposit', { id: 'b1', coin: 'ton', gram: 5, initData: initData(1, 0, 'other') });
  assert.equal(bad.s, 401);
  assert.equal((await post('/deposit', { id: 'b2', coin: 'ton', gram: 5, initData: '' })).s, 401);
  await stop(); await start({ TON_ADDR: '' });
  const r = await post('/deposit', { id: 'b3', coin: 'ton', gram: 5, initData: initData(1) });
  assert.deepEqual([r.s, r.j.error], [503, 'no_ton_address']);
  const h = await (await fetch(BASE + '/health')).json();
  assert.deepEqual(h.payments, { botToken: 'ok', tonAddress: false, stars: 'off' });
});

test('Telegram Stars: invoice, checkout check and a single credit per charge', async () => {
  const calls = path.join(dir, 'calls.log'), env = { RAILWAY_ENVIRONMENT_ID: 'e', RAILWAY_PUBLIC_DOMAIN: 'app.example.com', PUBLIC_URL: 'casehunt', MOCK_CALLS: calls };
  const log = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
  await stop(); await start(env);
  await sleep(200);

  // неверный PUBLIC_URL не ломает ни манифест, ни вебхук
  const manifest = await (await fetch(BASE + '/tonconnect-manifest.json', { headers: { 'X-Forwarded-Host': 'app.example.com' } })).json();
  assert.equal(manifest.url, 'https://app.example.com');
  const hook = log().find(c => c[0] === 'setWebhook')[1];
  assert.equal(hook.url, 'https://app.example.com/tg/webhook');

  const me = initData(9);
  const inv = await post('/deposit', { id: 'st1', coin: 'stars', gram: 5, initData: me });
  assert.equal(inv.s, 200);
  assert.equal(inv.j.amount, 357);
  const update = async (body, secret = hook.secret_token) => (await fetch(BASE + '/tg/webhook', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(body) })).status;
  const pay = { currency: 'XTR', total_amount: 357, invoice_payload: 'st1' };
  const answer = async from => { await update({ pre_checkout_query: { id: 'q', from: { id: from }, ...pay } }); return log().filter(c => c[0] === 'answerPreCheckoutQuery').pop()[1].ok; };
  assert.equal(await answer(9), true);
  assert.equal(await answer(8), false);

  const paid = { message: { from: { id: 9 }, successful_payment: { ...pay, telegram_payment_charge_id: 'ch1' } } };
  assert.equal(await update(paid, 'wrong'), 401);
  assert.equal((await status('st1', me)).j.state, 'wait');
  assert.equal(await update(paid), 200);
  assert.equal(await update(paid), 200);
  assert.equal((await status('st1', me)).j.balance, 5.25); // бонус и для звёзд
  assert.equal(await answer(9), false);
  assert.equal((await post('/me', { initData: me })).j.available, 0); // звёзды не выводятся в крипту

  // от 10 звёзд, и списывается ровно выбранное число
  const small = await post('/deposit', { id: 'st10', coin: 'stars', stars: 10, initData: me });
  assert.deepEqual([small.s, small.j.amount, small.j.gram], [200, 10, 0.14]);
  assert.equal((await post('/deposit', { id: 'st12', coin: 'stars', stars: 12, initData: me })).j.amount, 12);
  assert.equal((await post('/deposit', { id: 'st9', coin: 'stars', stars: 9, initData: me })).s, 400);
  await update({ message: { from: { id: 9 }, successful_payment: { currency: 'XTR', total_amount: 10, invoice_payload: 'st10', telegram_payment_charge_id: 'ch10' } } });
  assert.equal((await status('st10', me)).j.balance, 5.4);
  const open = await fetch(BASE + '/open', { redirect: 'manual' });
  assert.equal(open.headers.get('location'), 'https://t.me/test_bot');

  // чужой вебхук не перезаписывается
  fs.rmSync(calls); await stop(); await start({ ...env, MOCK_WEBHOOK: 'https://other.example.org/bot' });
  await sleep(200);
  assert.equal(log().some(c => c[0] === 'setWebhook'), false);
  assert.equal((await post('/deposit', { id: 'st2', coin: 'stars', gram: 5, initData: me })).j.error, 'no_stars');
});
