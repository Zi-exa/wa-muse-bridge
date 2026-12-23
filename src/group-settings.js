'use strict';

const fs = require('fs');
const path = require('path');
const { config } = require('./config');

const FILE = path.join(config.root, 'data', 'group-settings.json');

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { muted: data.muted || {} };
  } catch {
    return { muted: {} };
  }
}

function save(settings) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(settings, null, 2));
}

function isMuted(groupJid) {
  return Boolean(load().muted[groupJid]);
}

function setMuted(groupJid, muted) {
  const settings = load();
  if (muted) settings.muted[groupJid] = true;
  else delete settings.muted[groupJid];
  save(settings);
  return muted;
}

module.exports = { isMuted, setMuted, load };
