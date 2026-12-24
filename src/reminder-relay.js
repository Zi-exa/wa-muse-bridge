'use strict';

const fs = require('fs');
const path = require('path');
const { config } = require('./config');

/**
 * Store relay pengingat Muse -> WhatsApp (data/reminder-relay.json):
 * - seen: fingerprint kartu yang sudah diteruskan ke WA (dedupe).
 * - watches: jadwal kartu pending yang dibaca dari balasan konfirmasi
 *   Muse di chat ({key, threadUrl, jid, title, desc, pendingMessage,
 *   nextFireAt, updatedAt}) supaya relay bisa memeriksa Muse tepat di
 *   sekitar waktu jatuhnya.
 * - threadState: bubble terbawah terakhir per thread ({lastBubble}),
 *   baseline untuk mendeteksi bubble pengiriman baru.
 */
function createRelayStore(
  file = path.join(config.root, 'data', 'reminder-relay.json'),
) {
  function loadState() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        seen:
          data.seen && typeof data.seen === 'object' ? data.seen : {},
        watches:
          data.watches && typeof data.watches === 'object'
            ? data.watches
            : {},
        threadState:
          data.threadState && typeof data.threadState === 'object'
            ? data.threadState
            : {},
      };
    } catch {
      return { seen: {}, watches: {}, threadState: {} };
    }
  }

  function saveState(state) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
  }

  return {
    file,
    has(fp) {
      return Boolean(loadState().seen[fp]);
    },
    mark(fp) {
      const state = loadState();
      state.seen[fp] = new Date().toISOString();
      saveState(state);
    },
    list() {
      return loadState().seen;
    },
    listWatches() {
      return Object.values(loadState().watches);
    },
    getWatch(key) {
      return loadState().watches[key] || null;
    },
    setWatch(key, value) {
      const state = loadState();
      state.watches[key] = {
        ...(state.watches[key] || {}),
        ...value,
        key,
        updatedAt: new Date().toISOString(),
      };
      saveState(state);
      return state.watches[key];
    },
    deleteWatch(key) {
      const state = loadState();
      if (!state.watches[key]) return false;
      delete state.watches[key];
      saveState(state);
      return true;
    },
    getThreadState(threadUrl) {
      return loadState().threadState[threadUrl] || null;
    },
    setThreadState(threadUrl, value) {
      const state = loadState();
      state.threadState[threadUrl] = {
        ...(state.threadState[threadUrl] || {}),
        ...value,
      };
      saveState(state);
      return state.threadState[threadUrl];
    },
  };
}

module.exports = { createRelayStore };
