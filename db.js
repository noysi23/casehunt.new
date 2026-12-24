/**
 * CaseHunt: база игроков (SQLite, встроенный модуль node:sqlite, Node 22.13+).
 * Один файл casehunt.db в DATA_DIR. Зависимостей нет.
 *
 *   users  — профиль из Telegram (id, имя, фамилия, @username, ссылка на аватар) и даты входа
 *   saves  — прогресс игрока целиком (JSON), номер версии rev для защиты от затирания с другого устройства
 */
const { DatabaseSync } = require('node:sqlite');
const path = require('path'), fs = require('fs');

function open(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'casehunt.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS users (
      id         INTEGER PRIMARY KEY,
      first_name TEXT NOT NULL DEFAULT '',
      last_name  TEXT NOT NULL DEFAULT '',
      username   TEXT NOT NULL DEFAULT '',
      photo_url  TEXT NOT NULL DEFAULT '',
      lang       TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_seen  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS saves (
      user_id    INTEGER PRIMARY KEY REFERENCES users(id),
      rev        INTEGER NOT NULL,
      data       TEXT NOT NULL,
      bal        REAL NOT NULL DEFAULT 0,
      wag        REAL NOT NULL DEFAULT 0,
      opened     INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS saves_wag ON saves(wag DESC);
    CREATE TABLE IF NOT EXISTS wallets (user_id INTEGER PRIMARY KEY REFERENCES users(id), balance REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wallet_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id), ref TEXT NOT NULL UNIQUE, amount REAL NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS wheel_spins (user_id INTEGER PRIMARY KEY REFERENCES users(id), last_spin INTEGER NOT NULL, spin_id TEXT NOT NULL, prize_json TEXT NOT NULL);
  `);

  const q = {
    upsertUser: db.prepare(`
      INSERT INTO users (id, first_name, last_name, username, photo_url, lang, created_at, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name,
        username = excluded.username, photo_url = excluded.photo_url, lang = excluded.lang, last_seen = excluded.last_seen`),
    getSave: db.prepare('SELECT rev, data, updated_at FROM saves WHERE user_id = ?'),
    insertSave: db.prepare(`INSERT OR IGNORE INTO saves (user_id, rev, data, bal, wag, opened, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?)`),
    updateSave: db.prepare(`UPDATE saves SET rev = rev + 1, data = ?, bal = ?, wag = ?, opened = ?, updated_at = ? WHERE user_id = ? AND rev = ?`),
    count: db.prepare('SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM saves) AS saves, (SELECT COUNT(*) FROM users WHERE last_seen > ?) AS day'),
    getBalance: db.prepare('SELECT balance FROM wallets WHERE user_id = ?'),
    insertWalletTx: db.prepare('INSERT OR IGNORE INTO wallet_transactions (user_id, ref, amount, created_at) VALUES (?, ?, ?, ?)'),
    addWallet: db.prepare(`INSERT INTO wallets (user_id, balance, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET balance = wallets.balance + excluded.balance, updated_at = excluded.updated_at`),
    getWheel: db.prepare('SELECT last_spin, spin_id, prize_json FROM wheel_spins WHERE user_id = ?'),
    setWheel: db.prepare(`INSERT INTO wheel_spins (user_id, last_spin, spin_id, prize_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET last_spin = excluded.last_spin, spin_id = excluded.spin_id, prize_json = excluded.prize_json`),
    recent: db.prepare(`SELECT u.id, u.first_name, u.last_name, u.username, u.created_at, u.last_seen, s.bal, s.wag, s.opened
      FROM users u LEFT JOIN saves s ON s.user_id = u.id ORDER BY u.last_seen DESC LIMIT ?`),
  };

  const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    /** профиль из Telegram: создаёт игрока или обновляет имя и аватар при каждом входе */
    touchUser(u) {
      const now = Date.now();
      q.upsertUser.run(u.id, u.first_name || '', u.last_name || '', u.username || '', u.photo_url || '', u.language_code || '', now, now);
    },
    getSave(id) { return q.getSave.get(id) || null; },
    getBalance(id) {
      const r = q.getBalance.get(id);
      return r ? Math.max(0, Number(r.balance) || 0) : 0;
    },
    creditBalance(id, amount, ref) {
      const value = Math.round(Number(amount) * 100) / 100;
      if (!Number.isSafeInteger(Number(id)) || !(value > 0) || typeof ref !== 'string' || !ref) return this.getBalance(id);
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = q.insertWalletTx.run(id, ref, value, Date.now());
        if (r.changes) q.addWallet.run(id, value, Date.now());
        const balance = this.getBalance(id);
        db.exec('COMMIT');
        return balance;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    getWheel(id) {
      const r = q.getWheel.get(id);
      if (!r) return null;
      let prize = null;
      try { prize = JSON.parse(r.prize_json); } catch (e) {}
      return { lastSpin: r.last_spin, spinId: r.spin_id, prize };
    },
    claimWheel(id, now, cooldownMs, spinId, prize) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = q.getWheel.get(id);
        if (r && now - r.last_spin < cooldownMs) {
          db.exec('ROLLBACK');
          return { ok: false, nextSpinAt: r.last_spin + cooldownMs };
        }
        q.setWheel.run(id, now, spinId, JSON.stringify(prize));
        db.exec('COMMIT');
        return { ok: true, lastSpin: now, nextSpinAt: now + cooldownMs, spinId, prize };
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    /**
     * Сохранение с проверкой версии. rev — версия, которую клиент получил последней (0 = у игрока ещё нет сохранения).
     * Вернёт { ok: true, rev } или { ok: false, current: { rev, data } }, если на сервере уже более свежая версия.
     */
    putSave(id, rev, data) {
      const now = Date.now(), j = JSON.stringify(data), m = [num(data.bal), num(data.wag), Math.max(0, Math.floor(num(data.opened)))];
      if (rev === 0) {
        const r = q.insertSave.run(id, j, ...m, now);
        if (r.changes) return { ok: true, rev: 1 };
      } else {
        const r = q.updateSave.run(j, ...m, now, id, rev);
        if (r.changes) return { ok: true, rev: rev + 1 };
      }
      return { ok: false, current: q.getSave.get(id) };
    },
    stats() {
      return { ...q.count.get(Date.now() - 864e5), recent: q.recent.all(50) };
    },
    close() { db.close(); },
  };
}

module.exports = { open };
