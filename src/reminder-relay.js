'use strict';

const fs = require('fs');
const path = require('path');
const { config } = require('./config');

/**
 * Store deduplikasi relay pengingat Muse -> WhatsApp.
 * Menyimpan fingerprint kartu pengingat yang sudah diteruskan ke WA
 * (data/reminder-relay.json) supaya polling berikutnya tidak mengirim ulang.
 */
function createRelayStore(
  file = path.join(config.root, 'data', 'reminder-relay.json'),
) {
  function load() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return data.seen && typeof data.seen === 'object' ? data.seen : {};
    } catch {
      return {};
    }
  }

  function save(seen) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ seen }, null, 2));
    fs.renameSync(tmp, file);
  }

  return {
    file,
    has(fp) {
      return Boolean(load()[fp]);
    },
    mark(fp) {
      const seen = load();
      seen[fp] = new Date().toISOString();
      save(seen);
    },
    list() {
      return load();
    },
  };
}

module.exports = { createRelayStore };
