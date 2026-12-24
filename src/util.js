'use strict';

/** Ambil hanya digit dari nomor/JID WhatsApp. */
function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

/** Normalisasi nomor ke format internasional digit saja (628...). */
function normalizeNumber(value) {
  let d = digitsOnly(value);
  if (d.startsWith('0')) d = '62' + d.slice(1);
  return d;
}

function escapeRegExp(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const HUMANIZE_RE =
  /\b(?:lebih\s+humanis|humanisasi|kalimatnya\s+ai(?:\s+banget)?|terlalu\s+ai|ai\s+banget)\b/i;
const SUMMARIZE_RE =
  /\b(?:simpulkan|ringkas|summari[sz]e)\b|\bbuat(?:kan)?\s+ringkasan\b/i;

/**
 * Deteksi maksud dari teks perintah di grup.
 * Mengembalikan 'humanize' | 'summarize' | null.
 */
function detectIntent(text) {
  const t = String(text || '');
  if (HUMANIZE_RE.test(t)) return 'humanize';
  if (SUMMARIZE_RE.test(t)) return 'summarize';
  return null;
}

/** Nama file aman: tanpa path traversal, tanpa karakter aneh. */
function sanitizeFilename(name, fallback = 'file') {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop()
    .replace(/[^\w.\-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return base && base !== '.' ? base : fallback;
}

/** Pecah teks panjang menjadi potongan <= maxLen untuk pesan WA. */
function chunkText(text, maxLen = 3500) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];

  const chunks = [];
  let current = '';
  const push = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  for (const paragraph of clean.split(/\n{2,}/)) {
    if (paragraph.length > maxLen) {
      push();
      for (let i = 0; i < paragraph.length; i += maxLen) {
        chunks.push(paragraph.slice(i, i + maxLen));
      }
      continue;
    }
    if (current && current.length + paragraph.length + 2 > maxLen) push();
    current += (current ? '\n\n' : '') + paragraph;
  }
  push();
  return chunks.length ? chunks : [clean.slice(0, maxLen)];
}

const TRIGGER_PHRASES = [
  'kalimatnya ai banget tolong dibuat lebih humanis',
  'kalimatnya ai banget',
  'tolong dibuat lebih humanis',
  'dibuat lebih humanis',
  'buatkan lebih humanis',
  'buat lebih humanis',
  'lebih humanis',
  'tolong simpulkan file ini',
  'tolong ringkas file ini',
  'simpulkan file ini',
  'ringkas file ini',
  'tolong simpulkan',
  'tolong ringkas',
  'simpulkan',
  'ringkas',
  'humanisasi',
  'summarize',
  'summarise',
];

const PHRASE_RE = new RegExp(
  TRIGGER_PHRASES.slice()
    .sort((a, b) => b.length - a.length)
    .map((p) => p.split(/\s+/).map(escapeRegExp).join('\\s+'))
    .join('|'),
  'i',
);

/**
 * Ambil sisa teks setelah perintah bot dibuang, untuk mode tanpa file:
 * "@628xxx tolong simpulkan file ini" -> ""
 * "bot, buat lebih humanis: Halo dunia" -> "Halo dunia"
 * "@lekto apa itu ringkasan?" -> "apa itu ringkasan?"
 */
function extractInlineText(text, botName = 'lekto') {
  let out = String(text || '').trim();

  // Buang mention/sapaan bot di awal (bisa lebih dari satu).
  const leadRe = new RegExp(
    `^(?:@\\d+|@?(?:bot|muse|${escapeRegExp(botName)})\\b)\\s*[:,]?\\s*`,
    'i',
  );
  while (leadRe.test(out)) out = out.replace(leadRe, '');
  out = out.replace(/@\d+/g, ' ').trim();

  // Kata sopan di depan perintah.
  out = out.replace(/^(?:tolong|plis|please|bantu|coba|mohon)\b[\s,:]*/i, '');

  // Hanya frasa perintah di AWAL teks yang dibuang, dengan batas kata.
  // "ringkasan" tidak boleh terpotong menjadi "an"; kata perintah di
  // tengah kalimat adalah isi permintaan dan harus dipertahankan.
  let hadCommand = false;
  const before = out;
  const cmdRe = new RegExp(
    `^(?:${PHRASE_RE.source})(?=$|[\\s:,.;!?\\-–—>])`,
    'i',
  );
  out = out.replace(cmdRe, '');
  if (out !== before) {
    hadCommand = true;
    out = out.replace(/^[\s:,.;!?\-–—>]+/, '');
    // "humanisasi teks ini: Halo" -> "Halo" (hanya bila diikuti tanda
    // baca/akhir teks, supaya "ringkas teks ini yang membahas AI" utuh).
    out = out.replace(
      /^(?:file|teks|tulisan|kalimat|paragraf|dokumen)(?:\s+(?:ini|berikut))?\s*(?=$|[:;,.\-–—>])[\s:,.;!?\-–—>]*/i,
      '',
    );
  }
  if (!hadCommand) out = out.replace(/^[\s:,.;!?\-–—>]+/, '');
  out = out.trim().replace(/[ \t]{2,}/g, ' ');
  return out;
}

/**
 * Buang mention (@nomor) dan sapaan pembuka bot saja, tanpa menghapus kata
 * perintah ("ringkas", "humanis", dst). Dipakai untuk menilai apakah pesan
 * yang meng-quote berisi instruksi nyata atau hanya quote kosong.
 */
function stripBotAddress(text, botName = 'lekto') {
  let out = String(text || '').trim();
  const prefixRe = new RegExp(
    `^(?:@\\d+|@?(?:bot|muse|${escapeRegExp(botName)})\\b)\\s*[:,]?\\s*`,
    'i',
  );
  while (prefixRe.test(out)) out = out.replace(prefixRe, '');
  return out
    .replace(/@\d+/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** Buka wrapper pesan WhatsApp (ephemeral/view-once/document+caption). */
function unwrapMessage(message, maxDepth = 5) {
  let m = message;
  for (let i = 0; i < maxDepth && m && typeof m === 'object'; i++) {
    const inner =
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message ||
      m.documentWithCaptionMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m || message || null;
}

/** Ambil contextInfo dari konten pesan apa pun (teks, gambar, dokumen, dll). */
function contextInfoFromMessage(message) {
  const m = unwrapMessage(message);
  if (!m || typeof m !== 'object') return null;
  const types = [
    m.extendedTextMessage,
    m.imageMessage,
    m.videoMessage,
    m.documentMessage,
    m.audioMessage,
    m.stickerMessage,
  ];
  for (const content of types) {
    if (content && typeof content === 'object' && content.contextInfo) {
      return content.contextInfo;
    }
  }
  for (const value of Object.values(m)) {
    if (value && typeof value === 'object' && value.contextInfo) {
      return value.contextInfo;
    }
  }
  return null;
}

/**
 * Pesan yang di-quote (sudah dibuka wrapper-nya), atau null.
 * Quote bisa menempel di extendedTextMessage, imageMessage, documentMessage, dll.
 */
function getQuotedMessage(message) {
  const quoted = contextInfoFromMessage(message)?.quotedMessage;
  return quoted ? unwrapMessage(quoted) : null;
}

/** Daftar JID yang di-mention di pesan (termasuk pada caption media). */
function getMentionedJids(message) {
  const jids = contextInfoFromMessage(message)?.mentionedJid;
  return Array.isArray(jids) ? jids : [];
}

/** Timestamp pesan (detik epoch) dari number/Long Baileys. */
function messageTimestampSeconds(value) {
  let n = 0;
  if (value && typeof value === 'object') {
    if (typeof value.toNumber === 'function') n = value.toNumber();
    else if (typeof value.low === 'number') n = value.low;
    else n = Number(value);
  } else {
    n = Number(value || 0);
  }
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 1e12) n = Math.floor(n / 1000); // sebagian versi memakai milidetik
  return n;
}

/**
 * Pesan dianggap basi (replay/offline) bila umurnya melewati graceSeconds.
 * requireTimestamp=true (riwayat append) juga menolak pesan tanpa timestamp.
 */
function isStaleMessage(
  timestamp,
  nowSec,
  graceSeconds,
  { requireTimestamp = false } = {},
) {
  const ts = messageTimestampSeconds(timestamp);
  if (!ts) return requireTimestamp;
  return nowSec - ts > graceSeconds;
}

/**
 * Deteksi balasan status/konfirmasi ("Ini filenya", "Sudah dibuat",
 * "Terlampir di bawah ini") yang bukan hasil kerja.
 * Dipakai untuk semua job, bukan hanya humanisasi.
 */
function looksLikeStatusReply(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (t.length > 400) return false;
  const lines = t.split(/\n+/).filter((l) => l.trim());
  if (lines.length > 3) return false;
  // Ada struktur (bullet/header/markdown) = kemungkinan besar hasil nyata.
  if (/^\s*(?:[-*•]|\d+[.)])\s/m.test(t) || /\*\*|^#/m.test(t)) return false;
  const sentenceEnds = (t.match(/[.!?](?:\s|$)/g) || []).length;
  if (sentenceEnds > 2) return false;
  // "Hasil ..." bisa berupa hasil nyata ("Hasil: ...", "Hasil ringkasan: ...").
  // Anggap status hanya bila langsung diikuti kata status/penyelesaian.
  if (/^hasil(?:nya)?\b/i.test(t)) {
    return (
      /^hasil(?:nya)?\s*(?:[:=–—-]\s*)?(?:sudah|telah|ada|tersedia|tersimpan|siap|selesai|terlampir|jadi)\b/i.test(
        t,
      ) || /^hasil(?:nya)?\s*[:=–—-]\s*$/i.test(t)
    );
  }
  const startRe =
    /^(ini|berikut|sudah|telah|done|here(?:'s| is)?|the file|file(?:nya)?|saya (?:sudah|telah))\b/i;
  const bodyRe =
    /\b(sudah|telah)\s+(?:dibuat|diperbarui|diubah|dirapikan|diproses|dikirim|disimpan|selesai|jadi)\b|\bterlampir\b/i;
  return startRe.test(t) || bodyRe.test(t);
}

/**
 * Buang kalimat proses Muse di awal hasil ringkasan, mis.
 * "Saya akan membaca file terlampir untuk membuat ringkasannya."
 * yang kadang ikut tertulis sebelum ringkasan sebenarnya.
 * Hanya membuang satu baris pembuka yang diikuti baris kosong + isi.
 */
function stripLeadingProcessNarration(text) {
  const clean = String(text || '').trim();
  const m = clean.match(/^([^\n]{1,240})\n\s*\n([\s\S]+)$/);
  if (!m) return clean;
  const first = m[1].trim();
  const rest = m[2].trim();
  if (!rest) return clean;
  if (/^[#*\-•\d>]/.test(first)) return clean;
  if (!/[.!?:]$/.test(first)) return clean;
  if (
    !/\b(?:file|berkas|dokumen|pdf|gambar|lampiran|isi|teks|materi)\b/i.test(first)
  ) {
    return clean;
  }
  const actionRe =
    /\b(?:baca|membaca|periksa|memeriksa|buka|membuka|tinjau|meninjau|analisis|menganalisis|ringkas|meringkas|ringkasan|susun|menyusun|siapkan|menyiapkan|kerjakan|mengerjakan|proses|memproses|rapikan|merapikan|humanis|humanisasi|menghumanisasi)\b/i;
  if (!actionRe.test(first)) return clean;
  // Pemain proses eksplisit: "Saya akan membaca file...", "Mari saya ringkas..."
  const actorRe = /\b(?:saya|aku|mari|izinkan\s+saya|akan\s+saya)\b/i;
  // Pembuka ringkas tanpa subjek: "Meringkas file terlampir untukmu."
  const gerundRe =
    /^(?:membaca|meringkas|menyusun|menyiapkan|memeriksa|meninjau|menganalisis|membuka|mengerjakan|memproses|merapikan|menghumanisasi)\b/i;
  // Penunjuk ringkasan: "Berikut ringkasan file terlampir:"
  const pointerRe = /^(?:berikut|ini|baik|siap|tentu|oke|ok)\b/i;
  const actor = actorRe.test(first);
  const shortOpener = first.length <= 160;
  if (!actor && !shortOpener) return clean;
  if (!actor && !gerundRe.test(first) && !pointerRe.test(first)) return clean;
  return rest;
}

const KNOWN_COMMANDS = new Set([
  'new',
  'status',
  'skills',
  'skill',
  'id',
  'help',
  'diam',
  'aktif',
]);

/**
 * Baca perintah "/nama argumen" dari teks grup, setelah mention/prefix bot
 * dibuang. Mengembalikan {name, args} atau null bila bukan perintah.
 */
function parseCommand(text, botName = 'lekto') {
  const t = stripBotAddress(text, botName);
  const m = t.match(/^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  return {
    name: m[1].toLowerCase(),
    args: (m[2] || '').trim(),
  };
}

// Siklus pause/resume 100 menit: jadwal pause UTC 00:00, 01:40, 03:20, ...
// 23:20, lalu reset ke 00:00 hari berikutnya (jeda pendek 40 menit sekali
// sehari). 100 menit tidak membagi habis 24 jam, jadi jadwal dihitung dari
// kelipatan 100 menit sejak tengah malam UTC.
const PAUSE_CYCLE_STEP_MS = 100 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Jadwal pause berikutnya (epoch ms) yang selalu setelah nowMs. */
function nextPauseBoundaryMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const offset = nowMs - dayStart;
  const next =
    (Math.floor(offset / PAUSE_CYCLE_STEP_MS) + 1) * PAUSE_CYCLE_STEP_MS;
  return dayStart + (next >= DAY_MS ? DAY_MS : next);
}

/** True bila buffer WebP animasi (chunk pertama VP8X dengan bit animasi 0x02). */
function isAnimatedWebp(buffer) {
  if (!buffer || buffer.length < 21 || typeof buffer.toString !== 'function') {
    return false;
  }
  return (
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP' &&
    buffer.toString('latin1', 12, 16) === 'VP8X' &&
    (buffer[20] & 0x02) !== 0
  );
}

module.exports = {
  digitsOnly,
  isAnimatedWebp,
  normalizeNumber,
  detectIntent,
  extractInlineText,
  stripBotAddress,
  unwrapMessage,
  getQuotedMessage,
  getMentionedJids,
  messageTimestampSeconds,
  isStaleMessage,
  looksLikeStatusReply,
  stripLeadingProcessNarration,
  nextPauseBoundaryMs,
  KNOWN_COMMANDS,
  parseCommand,
  sanitizeFilename,
  chunkText,
};
