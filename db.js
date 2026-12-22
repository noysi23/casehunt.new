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
