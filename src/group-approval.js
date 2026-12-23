'use strict';

const fs = require('fs');
const path = require('path');
const { config } = require('./config');

const FILE = path.join(config.root, 'data', 'approved-groups.json');

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function save(map) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(map, null, 2));
}

/** Grup dianggap disetujui bila ada di ALLOWED_GROUP_JIDS atau pernah diizinkan. */
function isApproved(jid) {
  if (!jid) return false;
  if (config.allowedGroupJids.has(jid)) return true;
  return Boolean(load()[jid]);
}

/** Setujui grup dan simpan nama grupnya untuk laporan. */
function approve(jid, subject = '') {
  const map = load();
  map[jid] = { subject, approvedAt: new Date().toISOString() };
  save(map);
}

function revoke(jid) {
  const map = load();
  if (!map[jid]) return false;
  delete map[jid];
  save(map);
  return true;
}

function list() {
  return Object.entries(load()).map(([jid, info]) => ({
    jid,
    subject: info.subject || '',
    approvedAt: info.approvedAt || '',
  }));
}

module.exports = { isApproved, approve, revoke, list };
