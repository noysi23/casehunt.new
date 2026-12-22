/**
 * CaseHunt: раздача сайта из папки public/ (без зависимостей).
 * Что умеет: gzip с кэшем в памяти, ETag и ответ 304, защита от выхода за пределы папки, dotfiles не отдаются.
 * index.html проходит через indexTransform (подставляется скрипт Telegram и адрес платёжного сервера).
 * Анимации подарков /packs/*.json читаются либо из папки public/packs, либо из больших файлов bundles/packs-N.bin
 * (их делает tools/make-bundles.js): так на хостинг загружается 4 файла вместо 235.
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
};
const GZ = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);
const GZ_MAX = 96 * 1048576;

/* оглавление больших файлов с анимациями: имя -> где лежат сжатые байты; сами данные читаются по запросу */
function loadBundles(dir) {
  const idx = new Map();
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^packs-\d+\.bin$/.test(f)).sort(); } catch (e) { return idx; }
  for (const f of files) {
    const fp = path.join(dir, f), fd = fs.openSync(fp, 'r');
    try {
      const size = fs.fstatSync(fd).size, mt = Math.floor(fs.fstatSync(fd).mtimeMs), m = Buffer.alloc(4);
      fs.readSync(fd, m, 0, 4, 0);
      if (m.toString() !== 'CHPK') { console.error('bundle: неверный формат файла', f); continue; }
      let off = 4; const h = Buffer.alloc(2);
      while (off + 2 <= size) {
        fs.readSync(fd, h, 0, 2, off);
        const nl = h.readUInt16BE(0), hb = Buffer.alloc(nl + 8);
        fs.readSync(fd, hb, 0, nl + 8, off + 2);
        const name = hb.toString('utf8', 0, nl), raw = hb.readUInt32BE(nl), gz = hb.readUInt32BE(nl + 4), start = off + 2 + nl + 8;
        if (start + gz > size) { console.error('bundle: файл обрезан (загрузился не полностью?)', f); break; }
        idx.set(name, { fp, start, gz, raw, mt }); off = start + gz;
      }
    } finally { fs.closeSync(fd); }
  }
  return idx;
}

function create({ root, indexTransform, bundlesDir }) {
  root = path.resolve(root);
  const bundle = bundlesDir ? loadBundles(bundlesDir) : new Map();
  console.log('анимации подарков в больших файлах:', bundle.size);
  const indexFile = path.join(root, 'index.html');
  const gzCache = new Map(); let gzBytes = 0;
  let idx = { mtime: -1, buf: null };

  const plain = (res, code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(text); };

  async function gzipped(key, buf) {
    let g = gzCache.get(key);
    if (!g) {
      g = await new Promise((ok, no) => zlib.gzip(buf, { level: 6 }, (e, r) => (e ? no(e) : ok(r))));
      if (gzBytes + g.length > GZ_MAX) { gzCache.clear(); gzBytes = 0; }
      gzCache.set(key, g); gzBytes += g.length;
    }
    return g;
  }

  async function serveBundle(req, res, b) {
    const etag = `W/"p${b.raw}-${b.gz}-${b.mt}"`;
    const h = { 'Content-Type': 'application/json; charset=utf-8', 'ETag': etag, 'Vary': 'Accept-Encoding', 'Cache-Control': 'public, max-age=3600' };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, h); return res.end(); }
    const fh = await fs.promises.open(b.fp, 'r'), buf = Buffer.alloc(b.gz);
    try { const r = await fh.read(buf, 0, b.gz, b.start); if (r.bytesRead !== b.gz) throw new Error('short read'); } finally { await fh.close(); }
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      h['Content-Encoding'] = 'gzip'; h['Content-Length'] = buf.length; res.writeHead(200, h); return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    const raw = zlib.gunzipSync(buf); h['Content-Length'] = raw.length; res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : raw);
  }

  return async function serve(req, res) {
    try {
      let p;
      try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { return plain(res, 400, 'bad request'); }
      if (p.includes('\0')) return plain(res, 400, 'bad request');
      if (p.endsWith('/')) p += 'index.html';
      const file = path.normalize(path.join(root, p));
      if (file !== root && !file.startsWith(root + path.sep)) return plain(res, 403, 'forbidden');
      if (path.basename(file).startsWith('.')) return plain(res, 404, 'not found');
      let st = null;
      try { st = await fs.promises.stat(file); } catch (e) { /* файла на диске нет */ }
      if (!st || !st.isFile()) {
        const b = p.startsWith('/packs/') ? bundle.get(p.slice(7)) : null;
        return b ? serveBundle(req, res, b) : plain(res, 404, 'not found');
      }

      const ext = path.extname(file).toLowerCase(), isIndex = file === indexFile;
      let buf = null, etag;
      if (isIndex) {
        if (idx.mtime !== st.mtimeMs) { idx = { mtime: st.mtimeMs, buf: Buffer.from(indexTransform(await fs.promises.readFile(file, 'utf8')), 'utf8') }; }
        buf = idx.buf; etag = `W/"i${buf.length}-${Math.floor(st.mtimeMs)}"`;
      } else etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;

      const heavy = /^\/(packs|covers)\//.test(p);
      const h = {
        'Content-Type': MIME[ext] || 'application/octet-stream', 'ETag': etag, 'Vary': 'Accept-Encoding',
        'Cache-Control': heavy ? 'public, max-age=3600' : 'no-cache',
      };
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, h); return res.end(); }

      const wantGz = GZ.has(ext) && st.size > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      if (wantGz) {
        if (!buf) buf = await fs.promises.readFile(file);
        const g = await gzipped(file + '|' + etag, buf);
        h['Content-Encoding'] = 'gzip'; h['Content-Length'] = g.length;
        res.writeHead(200, h); return res.end(req.method === 'HEAD' ? undefined : g);
      }
      if (buf) { h['Content-Length'] = buf.length; res.writeHead(200, h); return res.end(req.method === 'HEAD' ? undefined : buf); }
      h['Content-Length'] = st.size; res.writeHead(200, h);
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    } catch (e) {
      console.error('static', e && e.message);
      if (!res.headersSent) plain(res, 500, 'server error'); else res.destroy();
    }
  };
}

module.exports = { create };
