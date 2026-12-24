'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { config } = require('./config');
const { nextReminderFireMs } = require('./util');

/**
 * Store pengingat persisten (JSON). Satu file berisi semua pengingat
 * semua chat; scheduler di index.js yang menembak yang jatuh tempo.
 */
function createStore(file = path.join(config.root, 'data', 'reminders.json')) {
  function load() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data.reminders) ? data.reminders : [];
    } catch {
      return [];
    }
  }

  function save(list) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ reminders: list }, null, 2));
    fs.renameSync(tmp, file);
  }

  function newId(list) {
    let id;
    do {
      id = crypto.randomBytes(2).toString('hex').toUpperCase();
    } while (list.some((r) => r.id === id));
    return id;
  }

  return {
    file,
    load,
    listByJid(jid) {
      return load()
        .filter((r) => r.jid === jid)
        .sort((a, b) => a.nextFireAt - b.nextFireAt);
    },
    getById(id) {
      const want = String(id || '').toUpperCase();
      return load().find((r) => r.id === want) || null;
    },
    create({ jid, text, creatorJid = '', creatorIds = [], nextFireAt, repeat }) {
      const list = load();
      const reminder = {
        id: newId(list),
        jid,
        text,
        creatorJid,
        creatorIds,
        nextFireAt,
        repeat: repeat || { type: 'once' },
        createdAt: Date.now(),
      };
      list.push(reminder);
      save(list);
      return reminder;
    },
    cancel(id) {
      const want = String(id || '').toUpperCase();
      const list = load();
      const idx = list.findIndex((r) => r.id === want);
      if (idx < 0) return null;
      const [removed] = list.splice(idx, 1);
      save(list);
      return removed;
    },
    due(nowMs = Date.now()) {
      return load()
        .filter((r) => Number.isFinite(r.nextFireAt) && r.nextFireAt <= nowMs)
        .sort((a, b) => a.nextFireAt - b.nextFireAt);
    },
    /** Setelah terkirim: sekali jalan dihapus, berulang dimajukan ke jadwal berikutnya. */
    complete(id, nowMs = Date.now()) {
      const list = load();
      const idx = list.findIndex((r) => r.id === id);
      if (idx < 0) return null;
      const next = nextReminderFireMs(list[idx], nowMs);
      if (!next) {
        const [removed] = list.splice(idx, 1);
        save(list);
        return removed;
      }
      list[idx] = { ...list[idx], nextFireAt: next };
      save(list);
      return list[idx];
    },
  };
}

module.exports = { createStore };
