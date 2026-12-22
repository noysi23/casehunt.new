#!/usr/bin/env node
/**
 * Упаковывает папку с анимациями подарков (packs/*.json) в несколько больших файлов packs-1.bin, packs-2.bin, ...
 * Сервер читает их напрямую (web.js), раскладывать по папкам не нужно. Каждый файл внутри сжат gzip отдельно.
 *   node tools/make-bundles.js <папка_packs> <куда_положить> [лимит_МБ_на_файл=20]
 * Формат файла: "CHPK", затем записи: u16 длина имени, имя (utf8), u32 размер до сжатия, u32 размер сжатого, сжатые данные.
 */
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const [src, out, lim] = process.argv.slice(2);
if (!src || !out) { console.error('usage: node tools/make-bundles.js <packs_dir> <out_dir> [limit_mb]'); process.exit(1); }
const LIMIT = (Number(lim) || 20) * 1048576;
fs.mkdirSync(out, { recursive: true });
for (const f of fs.readdirSync(out)) if (/^packs-\d+\.bin$/.test(f)) fs.unlinkSync(path.join(out, f));
const files = fs.readdirSync(src).filter(f => /\.json$/.test(f)).sort();
let n = 1, parts = [], size = 0, total = 0;
const flush = () => {
  if (!parts.length) return;
  fs.writeFileSync(path.join(out, `packs-${n}.bin`), Buffer.concat([Buffer.from('CHPK'), ...parts]));
  console.log(`packs-${n}.bin  ${(size / 1048576).toFixed(1)} MB`); n++; parts = []; size = 0;
};
for (const f of files) {
  const raw = fs.readFileSync(path.join(src, f)), gz = zlib.gzipSync(raw, { level: 9 }), nm = Buffer.from(f, 'utf8');
  const h = Buffer.alloc(2 + nm.length + 8); h.writeUInt16BE(nm.length, 0); nm.copy(h, 2); h.writeUInt32BE(raw.length, 2 + nm.length); h.writeUInt32BE(gz.length, 6 + nm.length);
  if (size + h.length + gz.length > LIMIT) flush();
  parts.push(h, gz); size += h.length + gz.length; total++;
}
flush();
console.log(`файлов: ${total}`);
