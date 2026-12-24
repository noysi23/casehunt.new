/* подмена внешних API для тестов: Telegram getMe и toncenter; переводы берутся из файла MOCK_TX */
const fs = require('fs');
globalThis.fetch = async (url, opts) => {
  const u = new URL(url);
  const json = o => new Response(JSON.stringify(o), { status: 200 });
  if (u.host === 'api.telegram.org') {
    const method = u.pathname.split('/').pop();
    if (process.env.MOCK_CALLS && opts && opts.body) fs.appendFileSync(process.env.MOCK_CALLS, JSON.stringify([method, JSON.parse(opts.body)]) + '\n');
    if (method === 'getWebhookInfo') return json({ ok: true, result: { url: process.env.MOCK_WEBHOOK || '' } });
    if (method === 'createInvoiceLink') return json({ ok: true, result: 'https://t.me/$test-invoice' });
    return json({ ok: true, result: { username: 'test_bot' } });
  }
  if (u.host === 'toncenter.com') {
    let tx = [];
    try { tx = JSON.parse(fs.readFileSync(process.env.MOCK_TX, 'utf8')); } catch (e) {}
    const off = Number(u.searchParams.get('offset') || 0);
    return json({ transactions: tx.slice(off, off + 100) });
  }
  throw new Error('unexpected request to ' + u.host);
};
