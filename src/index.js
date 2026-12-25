'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const pino = require('pino');
const qrcode = require('qrcode-terminal');

// Baileys v7 adalah paket ESM; diimpor dinamis di startSocket().
// eslint-disable-next-line import/no-dynamic-require
let downloadContentFromMessage = null;

const { config } = require('./config');
const {
  runJob,
  pollThreadCards,
  pollScheduledTasks,
  warmBrowser,
  shutdownBrowser,
  clearGroupSession,
  loadGroupSessions,
  browserStatus,
} = require('./muse');
const { isMuted, setMuted } = require('./group-settings');
const { createRelayStore } = require('./reminder-relay');
const {
  isApproved,
  approve,
  list: listApproved,
} = require('./group-approval');
const { listSkills, findSkill } = require('./skills');
const {
  fetchSkillFromUrl,
  skillNameFromContent,
  isHttpUrl,
} = require('./skill-source');
const {
  digitsOnly,
  normalizeNumber,
  detectIntent,
  extractInlineText,
  stripBotAddress,
  unwrapMessage,
  getQuotedMessage,
  getQuotedParticipant,
  getQuotedStanzaId,
  getMentionedJids,
  messageTimestampSeconds,
  isStaleMessage,
  looksLikeStatusReply,
  isAnimatedWebp,
  parseReminderRequest,
  parseAckSchedule,
  parseScheduleTexts,
  KNOWN_COMMANDS,
  parseCommand,
  sanitizeFilename,
  chunkText,
} = require('./util');

const log = (...args) => console.log(new Date().toISOString(), ...args);

const relaySeenStore = createRelayStore();

/** Lebar gambar dalam px via sharp (dimuat malas); null bila gagal. */
async function imageWidthPx(fileAbs) {
  try {
    // eslint-disable-next-line global-require
    const sharp = require('sharp');
    const meta = await sharp(fileAbs).metadata();
    return meta.width || null;
  } catch {
    return null;
  }
}

for (const dir of [config.authDir, config.inboxDir, config.outDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

const MIME_TO_EXT = {
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

const ALLOWED_MIMES = new Set([
  ...Object.keys(MIME_TO_EXT),
  'application/octet-stream',
]);

const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const mediaCache = []; // {at, groupJid, senderJid, info}
const seenMessageIds = new Set();

let sock = null;
let connected = false;
let reconnectTimer = null;
const connectionWaiters = new Set();
const deniedGroupNotice = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Tunggu sampai socket WA aktif (dipakai saat kirim hasil setelah reconnect). */
function waitUntilConnected(timeoutMs = 60000) {
  if (connected && sock) return Promise.resolve(sock);
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null };
    waiter.timer = setTimeout(() => {
      connectionWaiters.delete(waiter);
      reject(new Error('koneksi WhatsApp belum tersambung'));
    }, timeoutMs);
    if (waiter.timer.unref) waiter.timer.unref();
    connectionWaiters.add(waiter);
  });
}

function flushConnectionWaiters(s) {
  connected = true;
  for (const waiter of [...connectionWaiters]) {
    connectionWaiters.delete(waiter);
    clearTimeout(waiter.timer);
    waiter.resolve(s);
  }
}

/** Kirim pesan lewat socket terbaru; tunggu reconnect bila koneksi sedang putus. */
async function sendWA(
  jid,
  payload,
  opts,
  { attempts = 2, connectedTimeoutMs = 60000 } = {},
) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      const live = await waitUntilConnected(connectedTimeoutMs);
      return await live.sendMessage(jid, payload, opts);
    } catch (err) {
      lastErr = err;
      log(
        `kirim WA gagal (percobaan ${i + 1}/${attempts} jid=${jid}): ${err?.message || err}`,
      );
      if (i < attempts - 1) await sleep(2000);
    }
  }
  throw lastErr;
}

let activeJob = null;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractText(messageObj) {
  if (!messageObj) return '';
  return (
    messageObj.conversation ||
    messageObj.extendedTextMessage?.text ||
    messageObj.imageMessage?.caption ||
    messageObj.documentMessage?.caption ||
    ''
  );
}

function mediaInfoOf(messageObj) {
  if (!messageObj) return null;
  if (messageObj.documentMessage) {
    const d = messageObj.documentMessage;
    return {
      content: d,
      type: 'document',
      filename: d.fileName || '',
      mimetype: d.mimetype || 'application/octet-stream',
    };
  }
  if (messageObj.imageMessage) {
    const im = messageObj.imageMessage;
    return {
      content: im,
      type: 'image',
      filename: im.fileName || '',
      mimetype: im.mimetype || 'image/jpeg',
    };
  }
  return null;
}

function pruneCache() {
  const now = Date.now();
  while (mediaCache.length && now - mediaCache[0].at > CACHE_TTL_MS) {
    mediaCache.shift();
  }
  if (mediaCache.length > 200) {
    mediaCache.splice(0, mediaCache.length - 200);
  }
}

function cacheMedia(groupJid, senderJid, info) {
  pruneCache();
  mediaCache.push({ at: Date.now(), groupJid, senderJid, info });
}

function latestCached(groupJid, senderJid) {
  pruneCache();
  for (let i = mediaCache.length - 1; i >= 0; i--) {
    const e = mediaCache[i];
    if (e.groupJid !== groupJid) continue;
    if (e.senderJid === senderJid) return e;
  }
  // Fallback: file terbaru di grup yang sama, hanya bila masih 30 menit.
  for (let i = mediaCache.length - 1; i >= 0; i--) {
    const e = mediaCache[i];
    if (e.groupJid !== groupJid) continue;
    if (Date.now() - e.at <= 30 * 60 * 1000) return e;
    break;
  }
  return null;
}

function isAllowedGroup(groupJid) {
  return config.allowedGroupJids.size === 0 || isApproved(groupJid);
}

/** Semua identitas pengirim (LID dan nomor telepon) dalam bentuk digit. */
function senderDigits(msg, jid) {
  return [jid, msg.key?.participantAlt, msg.key?.remoteJidAlt]
    .filter(Boolean)
    .map(digitsOnly)
    .filter(Boolean);
}

function isAllowedSender(ids) {
  if (config.ownerNumbers.size === 0) return true;
  return ids.some(
    (d) => config.ownerNumbers.has(d) || config.ownerNumbers.has(normalizeNumber(d)),
  );
}

/** Lebih ketat dari isAllowedSender: wajib OWNER_NUMBER terdaftar. */
function isOwner(ids) {
  if (config.ownerNumbers.size === 0) return false;
  return ids.some(
    (d) => config.ownerNumbers.has(d) || config.ownerNumbers.has(normalizeNumber(d)),
  );
}

// Grup yang baru ditambahkan dan menunggu persetujuan owner.
const pendingJoins = new Map(); // groupJid -> {timer, subject}
// Daftar bernomor dari perintah /grup terakhir (untuk /izinkan <nomor>).
let lastGroupList = [];
// Terakhir kali bot memberi pesan "sedang distop" per grup (throttle 5 menit).
const mutedNoticeAtByJid = new Map();
// Sesi pasang skill lewat DM: /skill pasang <nama> lalu kirim isi SKILL.md.
const SKILL_INSTALL_TTL_MS = 10 * 60 * 1000;
let pendingSkillInstall = null; // {name, startedAt}

/** Nama skill aman + path tujuannya (di dalam .agents/skills). */
function skillTarget(name) {
  const clean = String(name || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(clean)) return null;
  const dir = path.join(config.root, '.agents', 'skills', clean);
  return { name: clean, dir, file: path.join(dir, 'SKILL.md') };
}

function skillListText() {
  const skills = listSkills();
  if (!skills.length) return 'Belum ada skill terpasang.';
  return [
    `Skill terpasang (${skills.length}):`,
    ...skills.map(
      (sk) => `• ${sk.name}${sk.description ? `\n   ${sk.description}` : ''}`,
    ),
  ].join('\n');
}

/** Validasi + simpan isi SKILL.md. Mengembalikan nama skill final. */
function installSkillContent(name, content) {
  const t = skillTarget(name);
  if (!t) throw new Error('nama skill tidak valid');
  if (!String(content || '').trim()) throw new Error('isi skill kosong');
  if (Buffer.byteLength(content, 'utf8') > 200 * 1024) {
    throw new Error('isi skill terlalu besar (maksimal 200 KB)');
  }
  let body = content;
  // Tanpa frontmatter, tambahkan otomatis agar /skills menampilkan deskripsi.
  if (!/^\s*---\r?\n/.test(body)) {
    body =
      `---\nname: ${t.name}\n` +
      'description: "Skill dipasang owner via WhatsApp."\n---\n\n' +
      body;
  }
  fs.mkdirSync(t.dir, { recursive: true });
  fs.writeFileSync(t.file, body.trimEnd() + '\n', 'utf8');
  log(`skill ${t.name} dipasang owner`);
  return t.name;
}

async function notifyOwner(s, text) {
  const owners = [...config.ownerNumbers];
  if (!owners.length) return false;
  let sent = false;
  for (const n of owners) {
    try {
      await sendWA(`${n}@s.whatsapp.net`, { text });
      sent = true;
    } catch {}
  }
  return sent;
}

async function leaveUnauthorizedGroup(s, groupJid, reason) {
  const pending = pendingJoins.get(groupJid);
  if (pending?.timer) clearTimeout(pending.timer);
  pendingJoins.delete(groupJid);
  try {
    // Pakai socket terbaru: timer persetujuan bisa berjalan setelah reconnect.
    await (sock || s).groupLeave(groupJid);
    log(`bot keluar dari grup ${groupJid} (${reason})`);
  } catch (err) {
    log(`gagal keluar dari grup ${groupJid}: ${err.message}`);
  }
}

/** Saat bot ditambahkan ke grup baru: minta persetujuan owner atau keluar. */
async function guardNewGroup(s, groupJid) {
  if (isApproved(groupJid)) {
    log(`bot ditambahkan ke grup terizinkan ${groupJid}`);
    return;
  }
  if (pendingJoins.has(groupJid)) return;

  let subject = '';
  try {
    const meta = await s.groupMetadata(groupJid);
    subject = meta?.subject || '';
  } catch {}

  const minutes = config.joinApprovalMinutes;
  const autoLeave = config.autoLeaveNewGroups;
  let timer = null;
  if (autoLeave) {
    timer = setTimeout(() => {
      leaveUnauthorizedGroup(s, groupJid, 'waktu persetujuan habis').catch(
        () => {},
      );
    }, minutes * 60 * 1000);
    timer.unref();
  }
  pendingJoins.set(groupJid, { timer, subject });

  const notified = await notifyOwner(
    s,
    [
      '⚠️ Bot ditambahkan ke grup yang belum disetujui.',
      `Grup: ${subject || '(tanpa nama)'}`,
      `JID: ${groupJid}`,
      '',
      'Balas di chat ini:',
      `/izinkan ${groupJid}  → bot tetap di grup`,
      `/tolak ${groupJid}  → bot langsung keluar`,
      autoLeave
        ? `Tanpa balasan, bot keluar otomatis dalam ${minutes} menit.`
        : 'Tanpa balasan, bot tidak melayani grup ini (tidak keluar otomatis).',
    ].join('\n'),
  );
  log(
    `grup baru belum disetujui ${groupJid} (notif owner: ${notified}, autoLeave: ${autoLeave})`,
  );
  if (notified) markGroupKnown(groupJid);
  if (!notified && autoLeave) {
    await leaveUnauthorizedGroup(s, groupJid, 'OWNER_NUMBER kosong');
  }
}

// Baseline grup yang sudah dikenal. Pemindaian berkala hanya melaporkan
// grup yang BARU muncul, jadi tidak ada DM berulang untuk grup lama.
const KNOWN_GROUPS_FILE = path.join(config.root, 'data', 'known-groups.json');
const NEW_GROUP_NOTIFY_MAX_AGE_SECONDS = 48 * 60 * 60;
let groupScanRunning = false;

function loadKnownGroups() {
  try {
    const data = JSON.parse(fs.readFileSync(KNOWN_GROUPS_FILE, 'utf8'));
    return Array.isArray(data) ? new Set(data) : null;
  } catch {
    return null;
  }
}

function saveKnownGroups(groups) {
  fs.mkdirSync(path.dirname(KNOWN_GROUPS_FILE), { recursive: true });
  fs.writeFileSync(
    KNOWN_GROUPS_FILE,
    JSON.stringify([...groups].sort(), null, 2),
  );
}

function markGroupKnown(groupJid) {
  const known = loadKnownGroups();
  // Jangan buat baseline dari satu grup saja: run pertama harus memuat
  // semua grup yang sudah ada agar tidak dianggap semuanya baru.
  if (!known || known.has(groupJid)) return;
  known.add(groupJid);
  saveKnownGroups(known);
}

/**
 * Pindai grup yang diikuti dan beri tahu owner tentang grup BARU yang belum
 * disetujui. Dipanggil berkala supaya notifikasi tetap datang walau event
 * "ditambahkan ke grup" tidak dikirim WhatsApp.
 */
async function scanGroupsAndNotify(s) {
  if (s !== sock || !config.ownerNumbers.size || groupScanRunning) return;
  groupScanRunning = true;
  try {
    const groups = await s.groupFetchAllParticipating();
    const entries = Object.entries(groups || {});
    const current = new Set(entries.map(([jid]) => jid));
    const stored = loadKnownGroups();
    const firstRun = stored === null;
    const known = stored || new Set();
    // Grup yang sudah tidak diikuti dilupakan, supaya join ulang nanti
    // bisa dilaporkan lagi.
    for (const jid of [...known]) if (!current.has(jid)) known.delete(jid);

    const nowSec = Date.now() / 1000;
    const fresh = entries
      .filter(([jid, meta]) => {
        if (known.has(jid) || isApproved(jid)) return false;
        if (!firstRun) return true;
        // Run pertama: jangan banjiri owner dengan semua grup lama; hanya
        // grup yang baru dibuat (mis. grup yang baru dibuat owner).
        const creation = messageTimestampSeconds(meta?.creation);
        return (
          creation > 0 &&
          nowSec - creation < NEW_GROUP_NOTIFY_MAX_AGE_SECONDS
        );
      })
      .map(([jid, meta]) => ({ jid, subject: meta?.subject || '' }));

    if (fresh.length) {
      const sent = await notifyOwner(
        s,
        [
          '⚠️ Bot ada di grup yang belum disetujui:',
          ...fresh.map((g) => `• ${g.subject || '(tanpa nama)'} ${g.jid}`),
          '',
          'Balas di chat ini:',
          '/izinkan <jid>  → bot melayani grup itu',
          '/tolak <jid>    → bot keluar dari grup itu',
        ].join('\n'),
      );
      if (sent) log(`notif owner: ${fresh.length} grup baru belum disetujui`);
    }

    for (const jid of current) known.add(jid);
    saveKnownGroups(known);
    if (firstRun) log(`baseline grup disimpan: ${known.size} grup`);
  } catch (err) {
    log(`scan grup gagal: ${err?.message || err}`);
  } finally {
    groupScanRunning = false;
  }
}

async function handleOwnerDm(s, msg, cmd) {
  const reply = (text) =>
    sendWA(msg.key.remoteJid, { text }, { quoted: msg }).catch(() => {});
  const target = cmd.args.split(/\s+/).find(Boolean) || '';

  // Target perintah /izinkan & /tolak:
  // - JID langsung          : /izinkan 120363...@g.us
  // - nomor dari /grup      : /izinkan 2
  // - quote pesan berisi JID: balas /izinkan tanpa argumen
  // - tanpa argumen         : grup pertama yang menunggu
  const resolveDmTarget = () => {
    if (target) {
      if (/^\d+$/.test(target)) {
        return lastGroupList[Number(target) - 1]?.jid || null;
      }
      return target;
    }
    const quotedText = extractText(getQuotedMessage(msg.message) || {}).trim();
    const found = quotedText.match(/\b\d{10,}@g\.us\b/);
    return found ? found[0] : '';
  };

  if (cmd.name === 'grup' || cmd.name === 'groups') {
    let groups = {};
    try {
      groups = (await s.groupFetchAllParticipating()) || {};
    } catch (err) {
      return reply(`Gagal membaca daftar grup: ${err?.message || err}`);
    }
    const mode = (cmd.args || '').trim().toLowerCase().split(/\s+/)[0] || 'semua';
    const aliases = {
      all: 'semua',
      ok: 'dilayani',
      terlayani: 'dilayani',
      pending: 'belum',
      disetujui: 'dilayani',
    };
    const chosen = aliases[mode] || mode;
    if (!['semua', 'dilayani', 'baru', 'belum'].includes(chosen)) {
      return reply(
        'Format: /grup [dilayani|baru|belum]\n' +
          '/grup          → semua grup\n' +
          '/grup dilayani → grup yang sudah dilayani\n' +
          '/grup baru     → belum disetujui & baru dibuat (≤48 jam)\n' +
          '/grup belum    → semua yang belum disetujui',
      );
    }

    const nowSec = Date.now() / 1000;
    const newLimit = 48 * 60 * 60; // grup dianggap "baru" maksimal 48 jam
    const rows = Object.entries(groups)
      .map(([jid, meta]) => ({
        jid,
        subject: (meta?.subject || '').trim(),
        creation: messageTimestampSeconds(meta?.creation),
      }))
      .sort((a, b) => (a.subject || a.jid).localeCompare(b.subject || b.jid));
    if (!rows.length) return reply('Bot belum mengikuti grup apa pun.');

    const isNew = (g) => g.creation > 0 && nowSec - g.creation < newLimit;
    const served = rows.filter((g) => isApproved(g.jid));
    const fresh = rows.filter((g) => !isApproved(g.jid) && isNew(g));
    const pending = rows.filter((g) => !isApproved(g.jid) && !isNew(g));

    const ageOf = (g) => {
      const hours = (nowSec - g.creation) / 3600;
      if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} menit lalu`;
      if (hours < 48) return `${Math.round(hours)} jam lalu`;
      return `${Math.round(hours / 24)} hari lalu`;
    };

    const sections = [];
    const shown = [];
    const addSection = (title, list, withAge = false) => {
      if (!list.length) return;
      sections.push('', `${title} (${list.length})`, ...list.map((g) => {
        shown.push(g);
        return `${shown.length}. ${g.subject || '(tanpa nama)'}${
          withAge && g.creation ? ` (dibuat ${ageOf(g)})` : ''
        }\n   ${g.jid}`;
      }));
    };
    const label = {
      semua: 'semua',
      dilayani: 'dilayani',
      baru: 'baru',
      belum: 'belum disetujui',
    }[chosen];
    sections.push(`Daftar grup ${label}:`);

    if (chosen === 'semua' || chosen === 'dilayani') {
      addSection('✅ DILAYANI', served);
    }
    if (chosen === 'semua' || chosen === 'baru') {
      addSection('🆕 BELUM DISETUJUI · BARU', fresh, true);
    }
    if (chosen === 'semua' || chosen === 'belum') {
      addSection('⚠️ BELUM DISETUJUI', chosen === 'belum' ? [...fresh, ...pending] : pending);
    }
    if (sections.length === 1) sections.push('', '(tidak ada grup di kategori ini)');

    const shownUnapproved =
      (chosen !== 'dilayani') &&
      ((chosen === 'baru' && fresh.length) ||
        (chosen === 'belum' && (fresh.length || pending.length)) ||
        (chosen === 'semua' && (fresh.length || pending.length)));
    if (shownUnapproved) {
      sections.push(
        '',
        'Balas di chat ini:',
        '/izinkan <nomor|jid>  → bot melayani grup itu',
        '/tolak <nomor|jid>    → bot keluar dari grup itu',
      );
    }
    lastGroupList = shown;
    return reply(sections.join('\n'));
  }

  if (cmd.name === 'help') {
    return reply(
      [
        'Perintah lewat DM ke nomor bot (owner):',
        '/grup              – semua grup (bernomor)',
        '/grup dilayani     – grup yang sudah dilayani',
        '/grup baru         – belum disetujui & baru (≤48 jam)',
        '/grup belum        – semua yang belum disetujui',
        '/izinkan <nomor|jid> – izinkan grup',
        '/tolak <nomor|jid>   – keluarkan bot dari grup',
        '/stop <jid|nomor>    – diamkan bot di grup itu',
        '/aktif <jid|nomor>   – aktifkan lagi bot di grup itu',
        '/status            – grup menunggu & disetujui',
        '/skills            – daftar skill terpasang',
        '/skill pasang <nama> – mulai sesi pasang skill',
        '/skill batal       – batalkan sesi pasang',
        '/skill hapus <nama> – hapus skill',
        '/help              – bantuan ini',
        '',
        'Perintah di grup: /help /status /skills /skill /id /new /diam /aktif',
      ].join('\n'),
    );
  }

  if (cmd.name === 'skills') {
    return reply(
      skillListText() +
        '\n\nPasang: /skill pasang <nama> (lalu kirim isi SKILL.md)\n' +
        'Hapus: /skill hapus <nama>',
    );
  }

  if (cmd.name === 'skill') {
    const [sub, ...rest] = (cmd.args || '').split(/\s+/).filter(Boolean);
    if (!sub) {
      return reply(
        'Perintah skill di DM:\n' +
          '/skill pasang <nama> – mulai sesi pasang skill\n' +
          '/skill batal – batalkan sesi\n' +
          '/skill hapus <nama> – hapus skill\n' +
          '/skills – daftar skill',
      );
    }
    if (sub === 'batal') {
      const had = Boolean(pendingSkillInstall);
      pendingSkillInstall = null;
      return reply(had ? 'Sesi pasang skill dibatalkan.' : 'Tidak ada sesi pasang skill.');
    }
    if (sub === 'pasang') {
      const first = rest[0] || '';
      const second = rest[1] || '';
      const hint = isHttpUrl(first) ? second : first;
      const url = isHttpUrl(first) ? first : isHttpUrl(second) ? second : '';
      if (url) {
        if (!/^https:\/\//i.test(url)) return reply('Gunakan link https.');
        try {
          const fetched = await fetchSkillFromUrl(url, hint);
          const finalName =
            skillNameFromContent(fetched.content) ||
            hint ||
            fetched.name ||
            'skill';
          const installed = installSkillContent(finalName, fetched.content);
          return reply(
            `✅ Skill "${installed}" dipasang dari link.\n` +
              `Cek dengan /skills, lalu di grup: /skill ${installed} <perintah>`,
          );
        } catch (err) {
          return reply(`Gagal memasang dari link: ${err?.message || err}`);
        }
      }
      const t = skillTarget(first);
      if (!t) {
        return reply(
          'Nama skill tidak valid. Pakai huruf kecil/angka/-/_ (2-41 karakter).\n' +
            'Contoh: /skill pasang balas-formal',
        );
      }
      pendingSkillInstall = { name: t.name, startedAt: Date.now() };
      return reply(
        [
          `Sesi pasang skill "${t.name}" aktif (10 menit).`,
          'Kirim isi SKILL.md sekarang: teks, atau file .md/.txt.',
          'Bisa juga quote pesan/file yang berisi isinya.',
          'Ketik /skill batal untuk membatalkan.',
        ].join('\n'),
      );
    }
    if (sub === 'hapus') {
      const t = skillTarget(rest[0]);
      if (!t) return reply('Format: /skill hapus <nama>');
      if (!fs.existsSync(t.file)) {
        return reply(`Skill "${t.name}" tidak ditemukan.`);
      }
      fs.rmSync(t.dir, { recursive: true, force: true });
      log(`skill ${t.name} dihapus owner`);
      return reply(`🗑️ Skill "${t.name}" dihapus.`);
    }
    return reply(
      'Sub-perintah tidak dikenal. Pakai: /skill pasang|batal|hapus <nama>',
    );
  }

  if (cmd.name === 'stop' || cmd.name === 'diam' || cmd.name === 'aktif') {
    const jid = resolveDmTarget();
    if (jid === null) {
      return reply('Nomor itu tidak ada di daftar /grup terakhir. Kirim /grup dulu.');
    }
    if (!jid || !/@g\.us$/.test(jid)) {
      return reply(
        `Format: /${cmd.name} <jid grup>\n` +
          `Contoh: /${cmd.name} 120363414707733747@g.us\n` +
          'Bisa juga nomor dari /grup, atau quote pesan berisi JID grup.',
      );
    }
    const muted = cmd.name !== 'aktif';
    setMuted(jid, muted);
    log(`grup ${jid} ${muted ? 'DIAM' : 'AKTIF'} via DM owner`);
    return reply(
      muted
        ? `🔇 Bot distop (diam) di grup ${jid}.\nAktifkan lagi: /aktif ${jid}`
        : `🔊 Bot diaktifkan lagi di grup ${jid}.`,
    );
  }

  if (cmd.name === 'status') {
    const pending =
      [...pendingJoins.entries()]
        .map(([jid, p]) => `• menunggu: ${p.subject || ''} ${jid}`)
        .join('\n') || '(tidak ada yang menunggu)';
    const approved =
      listApproved()
        .map((a) => `• ${a.subject || ''} ${a.jid}`)
        .join('\n') || '(kosong)';
    return reply(
      `Menunggu persetujuan:\n${pending}\n\nDisetujui:\n${approved}`,
    );
  }

  if (cmd.name === 'izinkan') {
    let jid = resolveDmTarget();
    if (jid === null) {
      return reply('Nomor itu tidak ada di daftar /grup terakhir. Kirim /grup dulu.');
    }
    if (!jid) jid = [...pendingJoins.keys()][0];
    if (!jid) {
      return reply('Tidak ada grup yang menunggu. Format: /izinkan <nomor|jid>');
    }
    approve(jid, pendingJoins.get(jid)?.subject || '');
    const pending = pendingJoins.get(jid);
    if (pending?.timer) clearTimeout(pending.timer);
    pendingJoins.delete(jid);
    log(`grup ${jid} diizinkan owner`);
    return reply(`✅ Grup ${jid} diizinkan. Bot tetap di grup itu.`);
  }

  if (cmd.name === 'tolak') {
    let jid = resolveDmTarget();
    if (jid === null) {
      return reply('Nomor itu tidak ada di daftar /grup terakhir. Kirim /grup dulu.');
    }
    if (!jid) jid = [...pendingJoins.keys()][0];
    if (!jid) {
      return reply('Tidak ada grup yang menunggu. Format: /tolak <nomor|jid>');
    }
    await leaveUnauthorizedGroup(s, jid, 'ditolak owner');
    return reply(`🚪 Bot keluar dari grup ${jid}.`);
  }
}

/**
 * Isi SKILL.md yang dikirim owner setelah /skill pasang <nama>.
 * Menerima teks langsung, quote teks, atau file .md/.txt (langsung/quote).
 */
async function handleSkillInstallContent(s, msg) {
  if (!pendingSkillInstall) return false;
  const reply = (text) =>
    sendWA(msg.key.remoteJid, { text }, { quoted: msg }).catch(() => {});

  if (Date.now() - pendingSkillInstall.startedAt > SKILL_INSTALL_TTL_MS) {
    pendingSkillInstall = null;
    await reply(
      'Sesi pasang skill kedaluwarsa (10 menit). Mulai lagi dengan /skill pasang <nama>.',
    );
    return true;
  }

  const quoted = getQuotedMessage(msg.message);
  const doc = msg.message?.documentMessage || quoted?.documentMessage;
  let content = '';
  if (doc) {
    const mimetype = doc.mimetype || '';
    const filename = doc.fileName || '';
    if (
      !/^text\/(plain|markdown)$/i.test(mimetype) &&
      !/\.(md|txt)$/i.test(filename)
    ) {
      await reply('Hanya file .md atau .txt untuk isi skill.');
      return true;
    }
    try {
      const buffer = await downloadInfo({
        content: doc,
        type: 'document',
        filename,
        mimetype,
      });
      content = buffer.toString('utf8');
    } catch (err) {
      await reply(`Gagal membaca file: ${err?.message || err}`);
      return true;
    }
  } else {
    content = (extractText(msg.message) || extractText(quoted) || '').trim();
    if (content.startsWith('/')) {
      await reply(
        'Itu terlihat seperti perintah. Ketik /skill batal bila ingin membatalkan sesi.',
      );
      return true;
    }
  }

  if (!content.trim()) {
    await reply(
      'Belum ada isi. Kirim teks SKILL.md atau file .md/.txt, atau /skill batal.',
    );
    return true;
  }

  try {
    const installed = installSkillContent(pendingSkillInstall.name, content);
    pendingSkillInstall = null;
    await reply(
      `✅ Skill "${installed}" terpasang.\n` +
        `Cek dengan /skills, lalu di grup: /skill ${installed} <perintah>`,
    );
  } catch (err) {
    await reply(`Gagal memasang: ${err?.message || err}`);
  }
  return true;
}

/** Semua identitas (string JID) dari peserta pada event grup Baileys. */
function participantIdentities(p) {
  if (typeof p === 'string') return [p];
  return [
    p?.id,
    p?.jid,
    p?.lid,
    p?.lid?.id,
    p?.phoneNumber,
    p?.phoneNumber?.id,
  ].filter((v) => typeof v === 'string' && v);
}

async function handleGroupParticipants(s, update) {
  if (s !== sock) return;
  const { id, participants, action } = update || {};
  if (action !== 'add' || !id?.endsWith('@g.us')) return;
  const mine = myIdentities();
  if (!mine.length) return;
  const identities = (participants || []).flatMap(participantIdentities);
  const addedMe = identities
    .map((v) => digitsOnly(String(v).split(':')[0]))
    .some((d) => mine.includes(d));
  if (!isApproved(id)) {
    log(
      `event add grup belum disetujui ${id} addedMe=${addedMe} ` +
        `partisipan=${identities.slice(0, 6).join(',') || '-'}`,
    );
  }
  if (addedMe) await guardNewGroup(s, id);
}

/** Identitas bot (nomor telepon dan LID) dalam bentuk digit. */
function myIdentities() {
  const user = sock?.user || {};
  return [user.id, user.lid]
    .map((v) => digitsOnly(String(v || '').split(':')[0]))
    .filter(Boolean);
}

function isBotCalled(msg, text) {
  const mine = myIdentities();
  const mentioned = getMentionedJids(msg.message);
  if (mine.length && mentioned.some((j) => mine.includes(digitsOnly(j)))) {
    return true;
  }
  // Pengecualian: membalas/quote pesan bot sendiri dihitung sebagai
  // panggilan, tanpa perlu tag. Quote pesan orang lain tidak termasuk.
  const quotedFrom = getQuotedParticipant(msg.message);
  if (quotedFrom && mine.length && mine.includes(digitsOnly(quotedFrom))) {
    return true;
  }
  const prefixRe = new RegExp(`^@?${escapeRegExp(config.botName)}\\b`, 'i');
  return prefixRe.test(text.trim());
}

async function streamToBuffer(stream, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error(`ukuran file melebihi batas ${Math.floor(maxBytes / 1048576)} MB`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function downloadInfo(info) {
  if (!ALLOWED_MIMES.has(info.mimetype)) {
    throw new Error(`jenis file tidak didukung: ${info.mimetype}`);
  }
  const stream = await downloadContentFromMessage(info.content, info.type);
  return streamToBuffer(stream, config.maxFileBytes);
}

/**
 * Tentukan sumber job: file (quote/lampiran/cache) atau teks
 * (pesan yang di-quote / teks langsung setelah perintah).
 * Mengembalikan {kind:'file', info} | {kind:'text', text} | null.
 */
/** Sumber untuk /skill: quote didahulukan, lalu teks instruksi, lalu file cache. */
function resolveSkillSource(msg, groupJid, senderJid, instruction) {
  const quoted = getQuotedMessage(msg.message);
  const quotedInfo = mediaInfoOf(quoted);
  if (quotedInfo) return { kind: 'file', info: quotedInfo };

  const ownInfo = mediaInfoOf(msg.message);
  if (ownInfo) return { kind: 'file', info: ownInfo };

  const quotedText = extractText(quoted).trim();
  if (quotedText) return { kind: 'text', text: quotedText };

  if (instruction) return { kind: 'text', text: instruction };

  const cached = latestCached(groupJid, senderJid);
  return cached ? { kind: 'file', info: cached.info } : null;
}

function resolveJobSource(msg, groupJid, senderJid, text, intent) {
  const quoted = getQuotedMessage(msg.message);

  const quotedInfo = mediaInfoOf(quoted);
  if (quotedInfo) return { kind: 'file', info: quotedInfo };

  const ownInfo = mediaInfoOf(msg.message);
  if (ownInfo) return { kind: 'file', info: ownInfo };

  const quotedText = extractText(quoted).trim();
  if (quotedText) return { kind: 'text', text: quotedText };

  const inline = extractInlineText(text);
  const inlineOk = intent === 'chat' ? inline.length > 0 : inline.length >= 10;
  if (inlineOk) return { kind: 'text', text: inline };

  const cached = latestCached(groupJid, senderJid);
  return cached ? { kind: 'file', info: cached.info } : null;
}

function sendReaction(s, msg, emoji) {
  // Reaksi bersifat opsional: pakai socket terbaru, jangan pernah melempar.
  const live = sock;
  if (!live) return Promise.resolve();
  return live
    .sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } })
    .catch(() => {});
}

async function handleJob(s, msg, intent, text, opts = {}) {
  const groupJid = msg.key.remoteJid;
  const senderJid = msg.key.participant || groupJid;
  const jobId =
    Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const jobDir = path.join(config.inboxDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const jobState = {
    jobId,
    groupJid,
    msg,
    startedAt: Date.now(),
  };
  activeJob = jobState;

  await sendReaction(s, msg, '⏳');

  try {
    const resolved =
      opts.resolved || resolveJobSource(msg, groupJid, senderJid, text, intent);
    if (!resolved) {
      throw new Error(
        'tidak ada file/teks sumber. Quote file atau pesan teksnya, kirim file lalu mention bot, atau tulis teksnya langsung setelah perintah.',
      );
    }

    let sourceAbs;
    let sourceKind = 'file';
    if (resolved.kind === 'text') {
      sourceKind = 'text';
      sourceAbs = path.join(jobDir, 'teks-sumber.txt');
      fs.writeFileSync(sourceAbs, resolved.text, 'utf8');
      log(
        `[job ${jobId}] source=teks chars=${resolved.text.length} intent=${intent}`,
      );
    } else {
      const info = resolved.info;
      const buffer = await downloadInfo(info);
      let filename = sanitizeFilename(
        info.filename,
        'file' +
          (MIME_TO_EXT[info.mimetype] || '.bin'),
      );
      if (!path.extname(filename)) {
        filename += MIME_TO_EXT[info.mimetype] || '.bin';
      }
      sourceAbs = path.join(jobDir, filename);
      fs.writeFileSync(sourceAbs, buffer);
      log(`[job ${jobId}] file=${filename} bytes=${buffer.length} intent=${intent}`);
    }

    let outputAbs = await runJob({
      jobId,
      intent,
      sourceFileAbs: sourceAbs,
      userText: text,
      sourceKind,
      groupJid,
      skillName: opts.skillName || '',
    });

    const humanizeOutput =
      intent === 'humanize' || opts.skillName === 'humanisasi-file';
    const sourceBytes = fs.existsSync(sourceAbs)
      ? fs.statSync(sourceAbs).size
      : 0;
    const hasAttachments = (abs) => {
      try {
        return (
          fs.readdirSync(path.join(path.dirname(abs), 'attachments')).length > 0
        );
      } catch {
        return false;
      }
    };
    // Muse kadang hanya membalas "Ini versi yang sudah dibuat lebih humanis."
    // tanpa teks revisi. Jangan kirim itu sebagai hasil.
    const tooShort = (abs) => {
      try {
        const outBytes = fs.statSync(abs).size;
        if (outBytes === 0) return true;
        if (sourceBytes <= 5000) return false;
        return outBytes < 200 || (outBytes < 1000 && outBytes * 100 < sourceBytes);
      } catch {
        return true;
      }
    };
    // Untuk semua job: tolak balasan status/konfirmasi, apa pun ukurannya.
    const statusLike = (abs) => {
      try {
        return looksLikeStatusReply(fs.readFileSync(abs, 'utf8'));
      } catch {
        return true;
      }
    };
    const isTaskish = humanizeOutput || intent !== 'chat' || sourceKind === 'file';
    const badOutput = (abs) =>
      (isTaskish && statusLike(abs)) || (humanizeOutput && tooShort(abs));

    if (badOutput(outputAbs) && !hasAttachments(outputAbs)) {
      let outSize = 0;
      try {
        outSize = fs.statSync(outputAbs).size;
      } catch {}
      log(
        `[job ${jobId}] hasil mencurigakan ` +
          `(${outSize} bytes), ulangi sekali`,
      );
      outputAbs = await runJob({
        jobId,
        intent,
        sourceFileAbs: sourceAbs,
        userText: text,
        sourceKind,
        groupJid,
        skillName: opts.skillName || '',
        retryStrict: true,
      });
    }
    if (badOutput(outputAbs) && !hasAttachments(outputAbs)) {
      throw new Error('Muse tidak mengembalikan hasil yang lengkap');
    }
    // Pengiriman hasil teks sama untuk semua jenis job:
    // pendek = satu pesan, sedang = dipecah, sangat panjang = dokumen.
    const answer = fs.readFileSync(outputAbs, 'utf8').trim();
    if (answer) {
      if (answer.length <= 3500) {
        await sendWA(groupJid, { text: answer }, { quoted: msg });
      } else if (answer.length <= 12000) {
        const chunks = chunkText(answer);
        for (let i = 0; i < chunks.length; i++) {
          await sendWA(
            groupJid,
            { text: chunks[i] },
            i === 0 ? { quoted: msg } : undefined,
          );
          if (i < chunks.length - 1) {
            await new Promise((r) => setTimeout(r, 300));
          }
        }
      } else {
        await sendWA(
          groupJid,
          {
            document: Buffer.from(answer),
            fileName: path.basename(outputAbs),
            mimetype: 'text/plain',
            caption: '📄 Hasil lengkap (teks panjang):',
          },
          { quoted: msg },
        );
      }
    } else if (!hasAttachments(outputAbs)) {
      throw new Error('hasil kosong');
    }

    // Kirim file asli yang dilampirkan Muse (bila ada) ke grup.
    const attachDir = path.join(path.dirname(outputAbs), 'attachments');
    if (fs.existsSync(attachDir)) {
      for (const name of fs.readdirSync(attachDir)) {
        const fileAbs = path.join(attachDir, name);
        const ext = path.extname(name).slice(1).toLowerCase();
        const mime =
          {
            pdf: 'application/pdf',
            txt: 'text/plain',
            md: 'text/markdown',
            csv: 'text/csv',
            docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            json: 'application/json',
            zip: 'application/zip',
            png: 'image/png',
            jpg: 'image/jpeg',
            jpeg: 'image/jpeg',
            webp: 'image/webp',
            gif: 'image/gif',
          }[ext] || 'application/octet-stream';
        let payload;
        let sentLabel = name;
        // Salinan dokumen resolusi penuh untuk gambar lebar (HD): pesan
        // foto biasa dikompresi server WhatsApp, dokumen dikirim apa adanya.
        let hdDocument = null;
        let animatedWebp = false;
        if (mime === 'image/webp') {
          try {
            animatedWebp = isAnimatedWebp(
              fs.readFileSync(fileAbs).subarray(0, 21),
            );
          } catch {
            animatedWebp = false;
          }
        }
        if (animatedWebp) {
          // Jangan bekukan animasi jadi 1 frame: kirim file aslinya.
          payload = {
            document: fs.readFileSync(fileAbs),
            fileName: name,
            mimetype: mime,
            caption: `📎 File gambar dari Muse: ${name}`,
          };
        } else if (mime.startsWith('image/') && mime !== 'image/gif') {
          let imageAbs = fileAbs;
          let imageName = name;
          let imageMime = mime;
          if (mime === 'image/webp' || mime === 'image/png') {
            // WebP tidak tampil andal sebagai foto dan PNG lossless sangat
            // besar (mis. ±5 MB untuk 1408px); konversi ke JPEG kualitas
            // tinggi agar ringan tapi tetap tajam. Bila ffmpeg gagal,
            // WebP dikirim sebagai dokumen, PNG sebagai foto asli.
            const jpgName = `${path.basename(name, path.extname(name))}.jpg`;
            const jpgAbs = path.join(attachDir, jpgName);
            try {
              execFileSync(
                'ffmpeg',
                [
                  '-y',
                  '-loglevel',
                  'error',
                  '-i',
                  fileAbs,
                  '-frames:v',
                  '1',
                  '-q:v',
                  '2',
                  jpgAbs,
                ],
                { timeout: 30000 },
              );
              if (!fs.existsSync(jpgAbs) || !fs.statSync(jpgAbs).size) {
                throw new Error('hasil konversi kosong');
              }
              imageAbs = jpgAbs;
              imageName = jpgName;
              imageMime = 'image/jpeg';
            } catch (err) {
              log(`[job ${jobId}] gagal konversi ${name} ke JPG: ${err.message}`);
              if (mime === 'image/webp') {
                payload = {
                  document: fs.readFileSync(fileAbs),
                  fileName: name,
                  mimetype: mime,
                  caption: `📎 File gambar dari Muse: ${name}`,
                };
              }
            }
          }
          if (!payload) {
            payload = {
              image: fs.readFileSync(imageAbs),
              mimetype: imageMime,
              caption: `🖼️ Gambar dari Muse: ${imageName}`,
            };
            sentLabel = imageName;
            const width = await imageWidthPx(imageAbs);
            if (width && width >= 900) {
              hdDocument = {
                abs: imageAbs,
                name: imageName,
                mimetype: imageMime,
                width,
              };
            }
          }
        } else if (mime.startsWith('image/')) {
          payload = {
            image: fs.readFileSync(fileAbs),
            mimetype: mime,
            caption: `🖼️ Gambar dari Muse: ${name}`,
          };
        } else {
          payload = {
            document: fs.readFileSync(fileAbs),
            fileName: name,
            mimetype: mime,
            caption: `📎 File dari Muse: ${name}`,
          };
        }
        try {
          await sendWA(groupJid, payload, { quoted: msg });
          log(`[job ${jobId}] lampiran terkirim: ${sentLabel}`);
          if (hdDocument) {
            try {
              await sendWA(
                groupJid,
                {
                  document: fs.readFileSync(hdDocument.abs),
                  fileName: hdDocument.name,
                  mimetype: hdDocument.mimetype,
                  caption:
                    `📎 Versi HD asli (${hdDocument.width}px) — tanpa ` +
                    `kompresi WhatsApp: ${hdDocument.name}`,
                },
                { quoted: msg },
              );
              log(
                `[job ${jobId}] lampiran HD terkirim: ${hdDocument.name} (${hdDocument.width}px)`,
              );
            } catch (err) {
              log(
                `[job ${jobId}] gagal kirim versi HD ${hdDocument.name}: ${err?.message || err}`,
              );
            }
          }
        } catch (err) {
          log(
            `[job ${jobId}] gagal kirim lampiran ${name}: ${err?.message || err}`,
          );
        }
      }
    }

    await sendReaction(s, msg, '✅');
    lastJobDoneAtByJid.set(groupJid, Date.now());
    log(`[job ${jobId}] selesai`);
    try {
      const ackText = fs.existsSync(outputAbs)
        ? fs.readFileSync(outputAbs, 'utf8')
        : '';
      const isReminderJob =
        parseReminderRequest(text, Date.now())?.kind === 'create' ||
        /kuingatkan|mengingatkan/i.test(ackText);
      if (isReminderJob) {
        recentReminderJobs.push({
          jid: groupJid,
          threadUrl: loadGroupSessions()[groupJid]?.threadUrl || '',
          at: Date.now(),
          bound: false,
          core: String(text || ''),
        });
        if (recentReminderJobs.length > 10) {
          recentReminderJobs.splice(0, recentReminderJobs.length - 10);
        }
      }
    } catch {}
  } catch (err) {
    log(`[job ${jobId}] gagal:`, err?.message || String(err));
    await sendReaction(s, msg, '❌').catch(() => {});
    await sendWA(
      groupJid,
      {
        text:
          '❌ Maaf, prosesnya gagal karena kendala teknis di server. ' +
          'Silakan coba kirim ulang perintahnya; kalau tetap gagal, detail penyebabnya ada di log server.',
      },
      { quoted: msg },
    ).catch(() => {});
  } finally {
    if (activeJob === jobState) activeJob = null;
  }
}

let queueSize = 0;
/** Tambahkan job ke antrean. false = antrean penuh. */
/** Pembatas konkurensi job WA: maks config.parallelTabs job jalan
 * bersamaan (selaras tab paralel daemon); sisanya mengantre FIFO. */
let activeTaskCount = 0;
const taskWaiters = [];

async function runTaskLimited(task) {
  let reserved = false;
  if (activeTaskCount >= config.parallelTabs) {
    await new Promise((resolve) => taskWaiters.push(resolve));
    reserved = true;
  }
  if (!reserved) activeTaskCount += 1;
  try {
    await task();
  } catch (err) {
    log('antrean:', err?.message || String(err));
  } finally {
    activeTaskCount -= 1;
    const next = taskWaiters.shift();
    if (next) {
      activeTaskCount += 1;
      next();
    }
  }
}

function enqueue(task) {
  if (queueSize >= config.maxQueueSize) return false;
  queueSize += 1;
  runTaskLimited(task).finally(() => {
    queueSize -= 1;
  });
  return true;
}

async function replyQueueFull(msg) {
  log(`antrean penuh (${queueSize}/${config.maxQueueSize}) — trigger ditolak`);
  await sendWA(
    msg.key.remoteJid,
    {
      text:
        '⏳ Antrean bot sedang penuh. Tunggu beberapa job selesai lalu kirim ulang perintahnya.',
    },
    { quoted: msg },
  ).catch(() => {});
}

/** Ubah argumen "/pengingat ..." menjadi teks prompt pengingat untuk Muse. */
function reminderTextFromSlashArgs(args) {
  const a = String(args || '').trim();
  if (!a || /^(daftar|list)\b/i.test(a)) {
    return 'Tampilkan daftar pengingat dan tugas terjadwal aktif saya.';
  }
  if (/^(hapus|batal)\b/i.test(a)) {
    return `Batalkan pengingat berikut ini: ${a.replace(/^(hapus|batal)\s*/i, '').trim()}`;
  }
  return `ingatkan saya ${a}`;
}

const HELP_TEXT = [
  'Perintah yang tersedia:',
  '/new – reset sesi chat Muse grup ini',
  '/status – status sesi, browser, antrean',
  '/skills – daftar skill yang terpasang',
  '/skill <nama> <perintah> – jalankan skill tertentu',
  '/id – tampilkan JID grup ini',
  '/diam /stop – bot diam di grup ini (admin)',
  '/aktif – aktifkan bot lagi di grup ini (admin)',
  'Dari DM owner: /stop <JID> dan /aktif <JID> untuk stop/aktifkan bot di grup mana pun.',
  '/pengingat – minta Muse tampilkan pengingat aktif',
  '/pengingat hapus <isi/ID> – minta Muse batalkan pengingat',
  '/help – bantuan ini',
  '',
  'Pengingat lewat Muse (mention Lekto, semua waktu WIB):',
  '• @lekto ingatkan saya besok jam 7 <isi> – sekali jalan',
  '• @lekto ingatkan saya dalam 30 menit <isi> – relatif',
  '• @lekto ingatkan saya tiap hari jam 6 <isi> – berulang harian',
  '• @lekto ingatkan saya tiap senin jam 8 <isi> – berulang mingguan',
  'Muse yang membuat jadwalnya; saat tiba, Lekto meneruskannya ke chat ini.',
  '',
  'Selain perintah di atas: mention/sapa Lekto untuk pertanyaan bebas, atau quote file/pesan lalu mention Lekto dengan permintaanmu (ringkas, humanisasi, ubah format).',
].join('\n');

async function handleCommand(s, msg, cmd, groupJid, senderJid) {
  const reply = (text) =>
    sendWA(groupJid, { text }, { quoted: msg }).catch(() => {});
  const adminOnly = isAllowedSender(senderDigits(msg, senderJid));

  switch (cmd.name) {
    case 'new': {
      if (!adminOnly) return reply('⛔ Perintah /new dibatasi untuk admin bot.');
      const cleared = clearGroupSession(groupJid);
      log(`reset sesi grup ${groupJid} cleared=${cleared}`);
      return reply(
        cleared
          ? '✅ Sesi chat Muse grup ini direset. Perintah berikutnya akan membuka sesi baru yang bersih.'
          : 'Sesi chat Muse grup ini memang belum ada. Perintah berikutnya akan membuka sesi baru.',
      );
    }
    case 'status': {
      const session = loadGroupSessions()[groupJid];
      return reply(
        [
          `Grup: ${groupJid}`,
          `Sesi Muse: ${session ? session.threadUrl : 'belum ada (dibuka saat perintah pertama)'}`,
          `Browser standby: ${browserStatus()}`,
          `Antrean: ${queueSize} job (termasuk yang sedang berjalan)`,
          `Mode grup: ${isMuted(groupJid) ? 'diam (/diam)' : 'aktif'}`,
        ].join('\n'),
      );
    }
    case 'skills': {
      const skills = listSkills();
      if (!skills.length) {
        return reply('Belum ada skill terpasang di .agents/skills/.');
      }
      return reply(
        [
          'Skill terpasang:',
          ...skills.map(
            (sk) =>
              `• ${sk.name}${sk.description ? `\n   ${sk.description}` : ''}`,
          ),
        ].join('\n'),
      );
    }
    case 'skill': {
      const [skillArg, ...restParts] = cmd.args.split(/\s+/);
      if (!skillArg) {
        return reply(
          'Format: /skill <nama> <perintah>\nContoh: /skill ringkas-file tolong ringkas file ini',
        );
      }
      const skill = findSkill(skillArg);
      if (!skill) {
        const names =
          listSkills()
            .map((sk) => sk.name)
            .join(', ') || '(belum ada)';
        return reply(`Skill "${skillArg}" tidak ditemukan. Tersedia: ${names}`);
      }
      const skillId = path.basename(path.dirname(skill.path));
      const instruction = restParts.join(' ').trim();
      const resolved = resolveSkillSource(
        msg,
        groupJid,
        senderJid,
        instruction,
      );
      if (!resolved) {
        return reply(
          'Tidak ada bahan. Quote file/pesan yang ingin diproses, atau tulis teksnya setelah perintah.',
        );
      }
      log(`skill ${skillId} dipanggil sender=${senderJid}`);
      const queued = enqueue(() =>
        handleJob(
          s,
          msg,
          'task',
          instruction || `jalankan skill ${skillId}`,
          { skillName: skillId, resolved },
        ),
      );
      if (!queued) return replyQueueFull(msg);
      return;
    }
    case 'id':
      return reply(`JID grup ini:\n${groupJid}`);
    case 'help':
      return reply(HELP_TEXT);
    case 'diam':
    case 'stop': {
      if (!adminOnly) {
        return reply('⛔ Perintah /diam dibatasi untuk admin bot.');
      }
      setMuted(groupJid, true);
      log(`grup ${groupJid} DIAM`);
      return reply(
        '🔇 Bot diam di grup ini. Kirim /aktif untuk mengaktifkan lagi.',
      );
    }
    case 'aktif': {
      if (!adminOnly) {
        return reply('⛔ Perintah /aktif dibatasi untuk admin bot.');
      }
      setMuted(groupJid, false);
      log(`grup ${groupJid} AKTIF`);
      return reply('🔊 Bot aktif lagi di grup ini.');
    }
    case 'pengingat':
    case 'ingat': {
      // Pengingat lewat Muse: teruskan sebagai prompt job biasa agar
      // Muse yang membuat/mengelola jadwalnya di thread grup ini.
      log(
        `pengingat via Muse sender=${senderJid} args=${(cmd.args || '').slice(0, 60)}`,
      );
      const queued = enqueue(() =>
        handleJob(s, msg, 'chat', reminderTextFromSlashArgs(cmd.args)),
      );
      if (!queued) return replyQueueFull(msg);
      return;
    }
    default:
      return reply(
        `Perintah /${cmd.name} tidak dikenal. Ketik /help untuk daftar perintah.`,
      );
  }
}

async function handleMessages(s, messages, upsertType = 'notify') {
  const nowSec = Date.now() / 1000;
  for (const msg of messages) {
    if (s !== sock) return;
    if (!msg?.message || msg.key?.fromMe) continue;

    const unwrapped = unwrapMessage(msg.message);
    if (!unwrapped) continue;
    msg.message = unwrapped;

    // 'append' = riwayat/sync (mis. banjir pesan lama setiap reconnect),
    // 'notify' = pesan live. Pesan lama dari keduanya ditolak: saat offline
    // lama, WhatsApp bisa mengirim ulang pesan lama sebagai notify juga.
    // Pesan tanpa timestamp hanya diterima pada notify.
    if (
      isStaleMessage(
        msg.messageTimestamp,
        nowSec,
        config.offlineMessageGraceSeconds,
        { requireTimestamp: upsertType === 'append' },
      )
    ) {
      continue;
    }

    const groupJid = msg.key.remoteJid;
    const senderJid = msg.key.participant || groupJid;
    const text = extractText(msg.message);
    let intent = detectIntent(text);
    const isDm = !groupJid?.endsWith('@g.us');

    if (!isDm && !isAllowedGroup(groupJid)) {
      if (
        !deniedGroupNotice.has(groupJid) &&
        (isBotCalled(msg, text) || parseCommand(text))
      ) {
        deniedGroupNotice.add(groupJid);
        log(
          `pesan di grup belum diizinkan JID=${groupJid} sender=${senderJid} ` +
            '(tambahkan ke ALLOWED_GROUP_JIDS di .env atau /izinkan)',
        );
        // Beri tahu owner sekali per grup: tanpa ini, bot yang ditambahkan ke
        // grup baru bisa diam saja bila event "masuk grup" tidak dikirim WA.
        notifyOwner(
          s,
          [
            '⚠️ Bot dipanggil di grup yang belum disetujui:',
            groupJid,
            '',
            `/izinkan ${groupJid}  → bot melayani grup itu`,
            `/tolak ${groupJid}    → bot keluar dari grup itu`,
          ].join('\n'),
        ).catch(() => {});
      }
      continue;
    }

    const dedupeKey = `${groupJid}|${msg.key.id}`;
    if (seenMessageIds.has(dedupeKey)) continue;
    seenMessageIds.add(dedupeKey);
    if (seenMessageIds.size > 5000) seenMessageIds.clear();

    if (isDm) {
      // DM: perintah owner (persetujuan grup, daftar grup, pasang skill).
      const dmCmd = parseCommand(text);
      const owner = isOwner(senderDigits(msg, senderJid));
      // Pengingat di DM khusus owner (DM umum memang hanya untuk perintah
      // owner); pengingat dikirim balik ke DM ini sebagai chat asal.
      if (
        owner &&
        !pendingSkillInstall &&
        dmCmd &&
        ['pengingat', 'ingat'].includes(dmCmd.name)
      ) {
        const queued = enqueue(() =>
          handleJob(s, msg, 'chat', reminderTextFromSlashArgs(dmCmd.args)),
        );
        if (!queued) await replyQueueFull(msg);
        continue;
      }
      if (
        owner &&
        !pendingSkillInstall &&
        parseReminderRequest(text, Date.now())
      ) {
        const queued = enqueue(() => handleJob(s, msg, 'chat', text));
        if (!queued) await replyQueueFull(msg);
        continue;
      }
      if (
        dmCmd &&
        [
          'izinkan',
          'tolak',
          'stop',
          'diam',
          'aktif',
          'status',
          'grup',
          'groups',
          'help',
          'skill',
          'skills',
        ].includes(dmCmd.name) &&
        owner
      ) {
        log(`DM owner: /${dmCmd.name} ${dmCmd.args || ''}`.trim());
        await handleOwnerDm(s, msg, dmCmd);
        continue;
      }
      if (pendingSkillInstall && owner) {
        await handleSkillInstallContent(s, msg);
      }
      continue;
    }

    log(
      `pesan masuk jid=${groupJid} part=${msg.key.participant || '-'} ` +
        `teks=${JSON.stringify(text.slice(0, 60))}`,
    );

    // Ingat file yang masuk ke grup agar bisa diambil belakangan.
    const ownInfo = mediaInfoOf(msg.message);
    if (ownInfo) cacheMedia(groupJid, senderJid, ownInfo);

    // Perintah "/..." tetap dilayani walau grup sedang /diam.
    // Perintah tak dikenal hanya dijawab bila bot memang dipanggil.
    const cmd = parseCommand(text);
    const called = isBotCalled(msg, text);
    if (cmd && (KNOWN_COMMANDS.has(cmd.name) || called)) {
      await handleCommand(s, msg, cmd, groupJid, senderJid);
      continue;
    }

    if (isMuted(groupJid)) {
      // Ada yang memanggil bot saat distop owner: beri tahu (maks 1x/5 menit).
      if (
        called &&
        Date.now() - (mutedNoticeAtByJid.get(groupJid) || 0) > 300000
      ) {
        mutedNoticeAtByJid.set(groupJid, Date.now());
        await sendWA(
          groupJid,
          {
            text:
              '🔇 Bot sedang distop oleh owner di grup ini, jadi tidak bisa dipakai dulu.',
          },
          { quoted: msg },
        ).catch(() => {});
      }
      continue;
    }
    if (!called) continue;

    const instruction = stripBotAddress(text);
    const hasInstruction = Boolean(
      instruction.replace(/[^\p{L}\p{N}]+/gu, ''),
    );

    // Pengingat di grup sengaja tidak dicegat di sini: teksnya diteruskan
    // ke Muse sebagai prompt biasa (job di bawah) agar Muse yang membuat
    // jadwalnya di thread grup ini. Saat pengingatnya tiba di Muse,
    // relay Muse->WA di bawah yang meneruskannya ke grup ini.

    // Hapus pesan bot sendiri via quote: quote pesan Lekto lalu tulis
    // "hapus pesan ini" (tag tidak wajib karena balasan ke pesan bot
    // sudah dihitung panggilan).
    if (/^hapus pesan ini\b/i.test(instruction.trim())) {
      const quotedFrom = getQuotedParticipant(msg.message);
      const stanzaId = getQuotedStanzaId(msg.message);
      if (
        quotedFrom &&
        stanzaId &&
        myIdentities().includes(digitsOnly(quotedFrom))
      ) {
        try {
          await sendWA(groupJid, {
            delete: {
              remoteJid: groupJid,
              fromMe: true,
              id: stanzaId,
              participant: quotedFrom,
            },
          });
          log(`pesan bot dihapus via quote jid=${groupJid} id=${stanzaId}`);
          await sendReaction(s, msg, '🗑️').catch(() => {});
        } catch (err) {
          log(`gagal hapus pesan via quote: ${err?.message || err}`);
          await sendWA(
            groupJid,
            { text: '❌ Gagal menghapus pesan itu.' },
            { quoted: msg },
          ).catch(() => {});
        }
      } else {
        await sendWA(
          groupJid,
          {
            text:
              'Perintah hapus hanya bisa untuk pesan Lekto sendiri: ' +
              'quote pesan Lekto lalu tulis "hapus pesan ini".',
          },
          { quoted: msg },
        ).catch(() => {});
      }
      continue;
    }

    // Dipanggil tanpa perintah ("@lekto" / "lekto?") -> perkenalan terpisah
    // dari panduan pemakaian.
    if (!intent && !hasInstruction) {
      await sendWA(
        groupJid,
        { text: 'Saya Lekto, asisten untuk grup ini.' },
        { quoted: msg },
      );
      await sendWA(groupJid, {
        text: [
          'Cara pakai:',
          '• @lekto <pertanyaan> → tanya apa saja',
          '• Quote file/pesan, lalu @lekto <perintah> → ringkas, humanisasi, ubah format',
          '• @lekto buatkan gambar ... → buat gambar',
          '• @lekto ingatkan saya besok jam 7 <isi> → pengingat (tiap hari/tiap senin juga bisa)',
          '• Balas/quote pesan Lekto langsung juga bisa, tanpa tag',
          '',
          'Perintah: /help /status /skills /skill /id /new /diam /aktif /pengingat',
        ].join('\n'),
      });
      continue;
    }

    if (!intent) {
      // Perintah umum: wajib mention/sapa bot atau balas pesan bot
      // (sudah dicek di atas). Quote pesan orang lain hanya menentukan
      // sumber file/teks, bukan pemicu.
      intent = 'chat';
    }

    // OWNER_NUMBER hanya membatasi perintah admin dan approval grup;
    // pemicu job tetap terbuka untuk semua anggota grup.
    log(
      `trigger intent=${intent} sender=${senderJid} text=${JSON.stringify(text.slice(0, 80))}`,
    );
    const queued = enqueue(() => handleJob(s, msg, intent, text));
    if (!queued) await replyQueueFull(msg);
  }
}

/** Bersihkan folder job lama di inbox/ dan out/ (retensi JOB_RETENTION_DAYS). */
function pruneOldJobs() {
  const cutoff = Date.now() - config.jobRetentionDays * 86400000;
  let removed = 0;
  for (const root of [config.inboxDir, config.outDir]) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const abs = path.join(root, entry.name);
      try {
        if (fs.statSync(abs).mtimeMs < cutoff) {
          fs.rmSync(abs, { recursive: true, force: true });
          removed += 1;
        }
      } catch {}
    }
  }
  if (removed) log(`pembersihan: ${removed} folder job lama dihapus`);
}

function scheduleReconnect(delayMs = 5000) {
  if (reconnectTimer) return;
  log(`koneksi tertutup, mencoba sambung ulang dalam ${delayMs / 1000} detik...`);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      await startSocket();
    } catch (err) {
      log('gagal start ulang WA:', err?.message || String(err));
      scheduleReconnect();
    }
  }, delayMs);
}

// Relay pengingat Muse -> WhatsApp: polling thread Muse tiap grup/DM
// yang punya sesi, dan meneruskan kartu pengingat terjadwal yang baru
// ("Mengirim pengingat: ...") ke chat asalnya. Dedupe persisten di
// data/reminder-relay.json berdasarkan thread + isi + urutan kemunculan.
let relayTimer = null;
let relayTickRunning = false;
const relayLastPollAt = new Map();
const recentReminderJobs = [];
let lastScheduledPollAt = 0;
const loggedUnmappedAt = new Map();

function normThreadUrl(u) {
  return String(u || '').split('?')[0].replace(/\/$/, '');
}
const lastJobDoneAtByJid = new Map();

async function fireRemindersRelayOnce() {
  if (relayTickRunning) return;
  relayTickRunning = true;
  try {
    const sessions = loadGroupSessions();
    // Jadwal akurat dari halaman global "See all scheduled tasks"
    // (panel kanan): tugas terpetakan ke grup lewat thread asalnya.
    if (Date.now() - lastScheduledPollAt >= 45000) {
      const firstThread = Object.values(sessions).find(
        (i) => i?.threadUrl,
      )?.threadUrl;
      if (firstThread) {
        lastScheduledPollAt = Date.now();
        try {
          const schedRes = await pollScheduledTasks(firstThread);
          const byThread = new Map(
            Object.entries(sessions).map(([jid, info]) => [
              normThreadUrl(info?.threadUrl),
              jid,
            ]),
          );
          for (const task of schedRes.tasks || []) {
            let tUrl = normThreadUrl(task.threadUrl);
            let jid = tUrl ? byThread.get(tUrl) : null;
            if (!jid && task.title) {
              const wMatch = relaySeenStore
                .listWatches()
                .find((w) => w.title === task.title);
              if (wMatch) {
                jid = wMatch.jid;
                if (!tUrl) tUrl = normThreadUrl(wMatch.threadUrl);
              }
            }
            if (!jid) {
              const bind = recentReminderJobs.find((r) => {
                if (r.bound || Date.now() - r.at >= 180000) return false;
                const titleWords = (task.title || '')
                  .toLowerCase()
                  .split(/[^\p{L}\p{N}]+/u)
                  .filter((w) => w.length > 3);
                const core = (r.core || '').toLowerCase();
                return titleWords.filter((w) => core.includes(w)).length >= 2;
              });
              if (bind) {
                bind.bound = true;
                jid = bind.jid;
                if (!tUrl) tUrl = normThreadUrl(bind.threadUrl);
              }
            }
            if (!jid || !tUrl) {
              const lk = `${task.title}|${tUrl}`;
              if (Date.now() - (loggedUnmappedAt.get(lk) || 0) > 3600000) {
                loggedUnmappedAt.set(lk, Date.now());
                log(
                  `jadwal global tak terpetakan title=${(task.title || '').slice(0, 40)} thread=${tUrl || '?'}`,
                );
              }
              continue;
            }
            const sched = parseScheduleTexts(
              {
                schedulePanel: `${task.timeText || ''}\n${task.cadenceText || ''}`,
                scheduleDetail: task.detailText || '',
              },
              Date.now(),
            );
            const watchKey = crypto
              .createHash('sha1')
              .update(`${tUrl}|${task.title || ''}`)
              .digest('hex')
              .slice(0, 16);
            const prevWatch = relaySeenStore.getWatch(watchKey);
            const nextFireAt =
              sched?.nextFireAt || prevWatch?.nextFireAt || null;
            relaySeenStore.setWatch(watchKey, {
              threadUrl: tUrl || prevWatch?.threadUrl || '',
              jid,
              title: task.title || '',
              desc: '',
              pendingMessage: '',
              nextFireAt,
            });
            if (!prevWatch || prevWatch.nextFireAt !== nextFireAt) {
              log(
                `watch terjadwal (panel) jid=${jid} title=${(task.title || '').slice(0, 40)} ` +
                  `nextFire=${nextFireAt ? new Date(nextFireAt).toISOString() : '(tidak terbaca)'}`,
              );
            }
          }
        } catch (err) {
          log(`poll jadwal global gagal: ${err?.message || err}`);
        }
      }
    }
    for (const [jid, info] of Object.entries(sessions)) {
      const threadUrl = info?.threadUrl;
      if (!threadUrl) continue;
      const isDmJid = jid.endsWith('@s.whatsapp.net');
      if (!isAllowedGroup(jid) && !isDmJid) continue;
      if (isMuted(jid)) continue;
      const watches = relaySeenStore
        .listWatches()
        .filter((w) => w.threadUrl === threadUrl);
      const dueSoon = watches.some(
        (w) => w.nextFireAt && w.nextFireAt <= Date.now() + 30000,
      );
      const throttleMs = dueSoon ? 8000 : 45000;
      if (Date.now() - (relayLastPollAt.get(jid) || 0) < throttleMs) continue;
      relayLastPollAt.set(jid, Date.now());
      let res;
      try {
        res = await pollThreadCards(threadUrl, { harvest: dueSoon });
      } catch (err) {
        log(`relay pengingat: poll gagal jid=${jid}: ${err?.message || err}`);
        continue;
      }
      const forwardCard = async (message, occ, dedupeMs = 12 * 3600 * 1000) => {
        const fp = crypto
          .createHash('sha1')
          .update(`${threadUrl}|${message}|${occ || 1}`)
          .digest('hex')
          .slice(0, 16);
        // Dedupe berjendela: kartu yang sama yang muncul lagi setelah
        // jendela dedupe lewat (pengingat berulang) diteruskan lagi.
        const seenAt = relaySeenStore.list()[fp];
        if (seenAt && Date.now() - Date.parse(seenAt) < dedupeMs) {
          return false;
        }
        try {
          await sendWA(jid, { text: `⏰ Pengingat: ${message}` });
        } catch (err) {
          // Grup tidak lagi bisa dikirimi bot (forbidden): tandai selesai
          // supaya tidak dicoba berulang tiap polling.
          if (/forbidden/i.test(err?.message || '')) {
            relaySeenStore.mark(fp);
            log(`relay dropped (forbidden) jid=${jid} fp=${fp}`);
            return false;
          }
          throw err;
        }
        relaySeenStore.mark(fp);
        log(
          `relay pengingat terkirim jid=${jid} fp=${fp} msg=${message.slice(0, 60)}`,
        );
        return true;
      };
      for (const card of res.cards || []) {
        const watchKey = crypto
          .createHash('sha1')
          .update(`${threadUrl}|${card.title || ''}`)
          .digest('hex')
          .slice(0, 16);
        if (card.pending) {
          const sched = parseAckSchedule(card.ackText, Date.now());
          const prevWatch = relaySeenStore.getWatch(watchKey);
          const nextFireAt = sched?.nextFireAt || prevWatch?.nextFireAt || null;
          relaySeenStore.setWatch(watchKey, {
            threadUrl,
            jid,
            title: card.title || '',
            desc: card.desc || '',
            pendingMessage: card.pendingMessage || '',
            nextFireAt,
          });
          if (!prevWatch || prevWatch.nextFireAt !== nextFireAt) {
            log(
              `watch pengingat pending jid=${jid} title=${(card.title || '').slice(0, 40)} ` +
                `nextFire=${nextFireAt ? new Date(nextFireAt).toISOString() : '(tidak terbaca)'}`,
            );
          }
          // Fallback: teks kartu sudah ada tapi bubble pesan tak kunjung
          // muncul >3 menit setelah jadwalnya — kirim teks kartunya.
          if (
            card.pendingMessage &&
            nextFireAt &&
            Date.now() > nextFireAt + 180000
          ) {
            try {
              if (await forwardCard(card.pendingMessage, card.occ)) {
                log(
                  `relay fallback jadwal jid=${jid} title=${(card.title || '').slice(0, 40)}`,
                );
              }
              relaySeenStore.deleteWatch(watchKey);
            } catch (err) {
              log(
                `relay fallback gagal jid=${jid}: ${err?.message || err}`,
              );
            }
          }
          continue;
        }
        if (!card.message) continue;
        const watch = relaySeenStore.getWatch(watchKey);
        if (watch?.nextFireAt && Date.now() < watch.nextFireAt - 120000) {
          continue;
        }
        try {
          await forwardCard(card.message, card.occ);
          relaySeenStore.deleteWatch(watchKey);
        } catch (err) {
          log(
            `relay pengingat gagal kirim jid=${jid}: ${err?.message || err}`,
          );
        }
      }
      // Fallback bubble terbaru: sebagian pengingat Muse muncul hanya
      // sebagai bubble pesan baru di chat (tanpa card). Bila bubble
      // terbawah berubah sejak baseline, bunyinya seperti pengiriman
      // pengingat, dan tidak ada job selesai baru-baru ini di grup ini
      // (agar balasan job biasa tidak ikut diteruskan) — teruskan bubble
      // itu sebagai pengingatnya.
      const bottomBubble = (res.lastBubbles || []).slice(-1)[0] || '';
      if (bottomBubble) {
        const prevBottom =
          relaySeenStore.getThreadState(threadUrl)?.lastBubble || '';
        const looksLikeReminder =
          /^(pengingat|waktunya)\b/i.test(bottomBubble) &&
          bottomBubble.length < 160;
        const jobRecent =
          Date.now() - (lastJobDoneAtByJid.get(jid) || 0) <= 180000;
        if (
          looksLikeReminder &&
          bottomBubble !== prevBottom &&
          !jobRecent
        ) {
          try {
            // Jendela dedupe pendek khusus bubble: teks pengingat yang
            // sama persis dari pengulangan baru (baseline sempat berubah
            // ke balasan lain di antaranya) harus tetap bisa terkirim.
            const sent = await forwardCard(bottomBubble, 1, 15 * 60 * 1000);
            if (sent) {
              log(
                `relay fallback bubble jid=${jid} msg=${bottomBubble.slice(0, 60)}`,
              );
            }
            for (const watch of watches) {
              relaySeenStore.deleteWatch(watch.key);
            }
            relaySeenStore.setThreadState(threadUrl, {
              jid,
              lastBubble: bottomBubble,
            });
          } catch (err) {
            log(
              `relay fallback bubble gagal jid=${jid}: ${err?.message || err}`,
            );
          }
        } else if (
          bottomBubble !== prevBottom &&
          !(looksLikeReminder && jobRecent)
        ) {
          relaySeenStore.setThreadState(threadUrl, {
            jid,
            lastBubble: bottomBubble,
          });
        }
      }
    }
  } finally {
    relayTickRunning = false;
  }
}

function startReminderRelay() {
  if (relayTimer) return;
  const tick = () =>
    fireRemindersRelayOnce().catch((err) =>
      log('relay pengingat:', err?.message || String(err)),
    );
  relayTimer = setInterval(tick, 10000);
  relayTimer.unref?.();
  log('relay pengingat Muse->WA aktif');
}

async function startSocket() {
  if (sock) return;
  const baileys = await import('@whiskeysockets/baileys');
  const makeWASocket = baileys.default || baileys.makeWASocket;
  const { useMultiFileAuthState, DisconnectReason } = baileys;
  downloadContentFromMessage = baileys.downloadContentFromMessage;

  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);

  const s = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
  });
  sock = s;
  connected = false;

  s.ev.on('creds.update', saveCreds);

  s.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (s !== sock) return;
    if (qr) {
      console.log('\nScan QR dengan WhatsApp nomor bot (Setelan > Perangkat tertaut):\n');
      try {
        qrcode.generate(qr, { small: true });
      } catch (err) {
        log('gagal menggambar QR, raw QR:', String(qr).slice(0, 80), err?.message);
      }
    }
    if (connection === 'open') {
      flushConnectionWaiters(s);
      startReminderRelay();
      log('terhubung sebagai', s.user?.id || '(nomor bot)');
      log('identitas bot (pn/lid):', myIdentities().join(', '));
      const desiredName = config.botProfileName;
      if (desiredName && s.user?.name !== desiredName) {
        s.updateProfileName(desiredName)
          .then(() => log(`nama profil WA bot diubah menjadi: ${desiredName}`))
          .catch((err) =>
            log('gagal mengubah nama profil WA bot:', err?.message),
          );
      }
    }
    if (connection === 'close') {
      connected = false;
      sock = null;
      const code = lastDisconnect?.error?.output?.statusCode;
      const errMsg =
        lastDisconnect?.error?.message ||
        lastDisconnect?.error?.output?.payload?.message ||
        '';
      log(`disconnect code=${code} msg=${errMsg}`);
      const loggedOut = code === DisconnectReason.loggedOut;
      if (loggedOut) {
        log(
          'Sesi logout. Hapus folder auth_info_baileys lalu jalankan ulang untuk pairing baru.',
        );
        process.exit(1);
      }
      scheduleReconnect();
    }
  });

  s.ev.on('messages.upsert', ({ messages, type }) => {
    if (s !== sock) return;
    if (type !== 'notify' && type !== 'append') return;
    handleMessages(s, messages, type).catch((err) =>
      log('handler pesan:', err?.message || String(err)),
    );
  });

  s.ev.on('group-participants.update', (update) => {
    handleGroupParticipants(s, update).catch((err) =>
      log('group-participants:', err?.message || String(err)),
    );
  });
}

log('wa-muse-bridge mulai');
log(`owner terdaftar: ${config.ownerNumbers.size} nomor`);
log(`grup diizinkan: ${config.allowedGroupJids.size ? [...config.allowedGroupJids].join(', ') : '(semua grup)'}`);
log(`gaya humanisasi: ${config.humanizeStyle}`);
log(`nama panggilan di grup: ${config.botName}`);
log(`antrean maksimum: ${config.maxQueueSize} job, retensi job: ${config.jobRetentionDays} hari`);
log(`auto-leave grup baru belum disetujui: ${config.autoLeaveNewGroups}`);
if (config.ownerNumbers.size === 0) {
  log(
    'PERINGATAN: OWNER_NUMBER kosong — DM approval grup tidak aktif ' +
      (config.autoLeaveNewGroups
        ? '(bot langsung keluar dari grup baru)'
        : '(grup baru diabaikan)') +
      ' dan perintah admin terbuka untuk siapa pun.',
  );
}
if (config.brain === 'browser') {
  // Browser standby dibuka sekali di awal agar perintah pertama pun cepat.
  warmBrowser().catch((err) => log('browser standby gagal start:', err.message));
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    shutdownBrowser();
    try {
      sock?.end?.(undefined);
    } catch {}
    process.exit(0);
  });
}

pruneOldJobs();
setInterval(pruneOldJobs, 6 * 60 * 60 * 1000).unref();

if (config.groupScanSeconds > 0) {
  // Pemindaian ringan: satu query metadata grup per interval, hanya untuk
  // melaporkan grup BARU yang belum disetujui.
  setInterval(() => {
    if (sock) scanGroupsAndNotify(sock);
  }, config.groupScanSeconds * 1000).unref();
}

startSocket().catch((err) => {
  console.error('gagal start:', err);
  process.exit(1);
});
