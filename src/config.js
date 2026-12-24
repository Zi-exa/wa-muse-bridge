'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeNumber } = require('./util');

const ROOT = path.join(__dirname, '..');

/** Parser .env sederhana (KEY=value), tanpa dependency tambahan. */
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadDotEnv(path.join(ROOT, '.env'));

function parseList(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function intFromEnv(name, fallback, { allowZero = false } = {}) {
  const n = parseInt(process.env[name] || '', 10);
  if (!Number.isFinite(n)) return fallback;
  if (allowZero) return n >= 0 ? n : fallback;
  return n > 0 ? n : fallback;
}

function boolFromEnv(name, fallback) {
  const value = process.env[name];
  if (value == null || value === '') return fallback;
  return !/^(0|false|no|off)$/i.test(String(value).trim());
}

const config = {
  root: ROOT,
  authDir: path.join(ROOT, 'auth_info_baileys'),
  inboxDir: path.join(ROOT, 'inbox'),
  outDir: path.join(ROOT, 'out'),

  // Nomor pemilik (admin bot + DM persetujuan grup). Kosong = siapa pun
  // dianggap admin untuk perintah /new, /diam, /aktif.
  ownerNumbers: new Set(parseList(process.env.OWNER_NUMBER).map(normalizeNumber)),

  // JID grup yang diizinkan, pisahkan koma. Kosong = semua grup (mode tes).
  allowedGroupJids: new Set(parseList(process.env.ALLOWED_GROUP_JIDS)),

  botName: (process.env.BOT_NAME || 'lekto').toLowerCase(),
  // Nama profil WA yang tampil di grup; bila diisi, bot menyamakannya saat connect.
  botProfileName: (process.env.BOT_PROFILE_NAME || '').trim(),
  humanizeStyle:
    process.env.HUMANIZE_STYLE || 'formal sopan, natural, tidak kaku',

  // Otak bot: 'browser' = Chromium/Firefox headless profile muse.ai,
  // 'cli' = Muse Code headless (`muse exec`, butuh login terminal).
  brain: (process.env.BRAIN || 'browser').toLowerCase(),
  // Direktori profile browser (Chrome --user-data-dir atau Firefox profile).
  browserProfile:
    process.env.BROWSER_PROFILE ||
    process.env.FIREFOX_PROFILE ||
    path.join(os.homedir(), '.config/chromium'),
  pythonBin: process.env.PYTHON_BIN
    ? path.resolve(
        process.env.PYTHON_BIN.startsWith('/') ? '/' : ROOT,
        process.env.PYTHON_BIN,
      )
    : path.join(ROOT, '.venv-browser', 'bin', 'python'),
  browserWorker: path.join(ROOT, 'browser', 'muse2_daemon.py'),
  // Browser standby ditutup otomatis setelah idle selama ini (0 = tidak pernah).
  browserIdleSeconds: intFromEnv('BROWSER_IDLE_SECONDS', 180, {
    allowZero: true,
  }),
  // Pesan lama (replay/offline) diabaikan bila umurnya melebihi ini.
  offlineMessageGraceSeconds: intFromEnv('OFFLINE_MESSAGE_GRACE_SECONDS', 180),
  // Batas antrean job (termasuk yang sedang berjalan) agar bot tidak dibanjiri.
  maxQueueSize: intFromEnv('MAX_QUEUE_SIZE', 6),
  // Job WA yang boleh jalan bersamaan (selaras tab paralel daemon).
  parallelTabs: Math.min(5, Math.max(1, intFromEnv('MUSE_PARALLEL_TABS', 5))),
  // Folder job lama di inbox/ dan out/ dihapus otomatis setelah sekian hari.
  jobRetentionDays: intFromEnv('JOB_RETENTION_DAYS', 7),
  // Grup baru yang belum disetujui: true = keluar otomatis setelah
  // JOIN_APPROVAL_MINUTES; false = hanya beri tahu owner (grup tidak dilayani
  // karena ALLOWED_GROUP_JIDS).
  autoLeaveNewGroups: boolFromEnv('AUTO_LEAVE_NEW_GROUPS', true),
  joinApprovalMinutes: intFromEnv('JOIN_APPROVAL_MINUTES', 10),
  // Interval pemindaian grup untuk notifikasi grup BARU (detik, 0 = mati).
  groupScanSeconds: intFromEnv('GROUP_SCAN_SECONDS', 60, { allowZero: true }),

  museBin: process.env.MUSE_BIN || 'muse',
  museExtraArgs: String(process.env.MUSE_EXTRA_ARGS || '')
    .split(/\s+/)
    .filter(Boolean),
  museMaxSteps: intFromEnv('MUSE_MAX_STEPS', 25),
  jobTimeoutMs: intFromEnv('JOB_TIMEOUT_MINUTES', 10) * 60 * 1000,
  maxFileBytes: intFromEnv('MAX_FILE_MB', 20) * 1024 * 1024,
};

module.exports = { config, ROOT };
