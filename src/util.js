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

/** JID pengirim pesan yang di-quote, atau null bila bukan balasan/quote. */
function getQuotedParticipant(message) {
  return contextInfoFromMessage(message)?.participant || null;
}

/** stanzaId pesan yang di-quote (kunci hapus pesan), atau null. */
function getQuotedStanzaId(message) {
  return contextInfoFromMessage(message)?.stanzaId || null;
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
  'stop',
  'aktif',
  'pengingat',
  'ingat',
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

// ---- Pengingat terjadwal (scheduler bot, zona WIB) ----
// Semua waktu yang ditulis pengguna ditafsirkan sebagai WIB (UTC+7).
// Indonesia tidak punya DST, jadi offset tetap cukup.
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const REMINDER_DAY_MS = 24 * 60 * 60 * 1000;
const REMINDER_WEEKDAYS = {
  minggu: 0,
  senin: 1,
  selasa: 2,
  rabu: 3,
  kamis: 4,
  jumat: 5,
  sabtu: 6,
};
const REMINDER_MONTHS = {
  januari: 0,
  februari: 1,
  maret: 2,
  april: 3,
  mei: 4,
  juni: 5,
  juli: 6,
  agustus: 7,
  september: 8,
  oktober: 9,
  november: 10,
  desember: 11,
};
function wibParts(ms) {
  const d = new Date(ms + WIB_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
  };
}

function wibEpoch(year, month, day, hour, minute) {
  return Date.UTC(year, month, day, hour, minute, 0) - WIB_OFFSET_MS;
}

function applyDayPart(hour, suffix) {
  let h = hour;
  if ((suffix === 'sore' || suffix === 'malam') && h < 12) h += 12;
  else if (suffix === 'siang' && h < 12) h += 12;
  else if (suffix === 'pagi' && h === 12) h = 0;
  return h;
}

/** Cari token jam ("jam 7", "pukul 15.30", "07:00", "7 malam") di teks kecil. */
function findTimeToken(lower) {
  let m = lower.match(
    /(?:jam|pukul)\s*(\d{1,2})(?:[.:](\d{2}))?\s*(pagi|siang|sore|malam)?/,
  );
  if (!m) m = lower.match(/\b(\d{1,2})[.:](\d{2})\s*(pagi|siang|sore|malam)?\b/);
  if (!m) return null;
  const hour = applyDayPart(parseInt(m[1], 10), m[3]);
  const minute = m[2] ? parseInt(m[2], 10) : 0;
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

const REMINDER_DEFAULT_HOUR_BY_DAYPART = {
  pagi: 7,
  siang: 12,
  sore: 16,
  malam: 19,
};

/** Epoch kemunculan hari-weekday terdekat yang masih di masa depan. */
function nextWeekdayEpoch(nowMs, weekday, hour, minute) {
  const p = wibParts(nowMs);
  const delta = (weekday - p.weekday + 7) % 7;
  let t = wibEpoch(p.year, p.month, p.day + delta, hour, minute);
  if (t <= nowMs) t += 7 * REMINDER_DAY_MS;
  return t;
}

const REMINDER_EXAMPLES =
  'Contoh: "ingatkan saya besok jam 7 deadline tugas", ' +
  '"ingatkan tiap hari jam 6 olahraga", "dalam 30 menit air mendidih".';

function cleanReminderMessage(text) {
  let t = String(text || '');
  t = t.replace(
    /(tolong\s+)?(atur|buat|buatkan|set|pasang)\s+pengingat\b/i,
    ' ',
  );
  t = t.replace(/\b(ingatkan|ingatin)\b(\s+(saya|kami|aku|kita|dong))?/i, ' ');
  t = t.replace(/\bremind\s+me\b/i, ' ');
  t = t.replace(/^pengingat\b/i, ' ');
  t = t.replace(/dalam\s+\d+\s*(detik|menit|jam|hari)\b/i, ' ');
  t = t.replace(/\d+\s*(detik|menit|jam|hari)\s+lagi\b/i, ' ');
  t = t.replace(/setengah\s+jam\s+lagi\b/i, ' ');
  t = t.replace(/sejam\s+lagi\b/i, ' ');
  t = t.replace(/(tiap|setiap)\s+hari\b/i, ' ');
  t = t.replace(
    /(tiap|setiap)\s+(senin|selasa|rabu|kamis|jumat|sabtu|minggu)\b/i,
    ' ',
  );
  t = t.replace(/(tiap|setiap)\s+(pagi|siang|sore|malam)\b/i, ' ');
  t = t.replace(
    /\btanggal\s+\d{1,2}\s+(januari|februari|maret|april|mei|juni|juli|agustus|september|oktober|november|desember)(\s+\d{4})?\b/i,
    ' ',
  );
  t = t.replace(/\b\d{1,2}[\/\-]\d{1,2}([\/\-]\d{2,4})?\b/, ' ');
  t = t.replace(/\bhari\s+ini\b/i, ' ');
  t = t.replace(/\bbesok\b/i, ' ');
  t = t.replace(/\bnanti\b/i, ' ');
  t = t.replace(/\b(senin|selasa|rabu|kamis|jumat|sabtu|minggu)\b/i, ' ');
  t = t.replace(
    /(?:jam|pukul)\s*\d{1,2}(?:[.:]\d{2})?\s*(pagi|siang|sore|malam)?/i,
    ' ',
  );
  t = t.replace(/\b\d{1,2}[.:]\d{2}\s*(pagi|siang|sore|malam)?\b/i, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[\s,:;.\-–—]+/, '');
  t = t.replace(/^(tolong|saya|kami|aku|kita|dong)\s+/i, '');
  t = t.replace(/^(pagi|siang|sore|malam)\s+/i, '');
  t = t.replace(/^(untuk|supaya|agar|tentang|bahwa)\s+/i, '');
  return t.trim();
}

/**
 * Baca perintah pengingat berbahasa alami (setelah mention bot dibuang).
 * Mengembalikan null bila bukan perintah pengingat, {kind:'list'},
 * {kind:'cancel', id}, {kind:'create', text, fireAtMs, repeat}, atau
 * {error} bila maksudnya pengingat tapi waktu/isi belum lengkap.
 */
function parseReminderRequest(rawText, nowMs = Date.now()) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const lower = text.toLowerCase();

  const cancelWithId = lower.match(
    /(?:batalkan|hapus|cancel|matikan)\s+(?:pengingat|jadwal|reminder)\s*[:#]?\s*([a-z0-9]{3,})/,
  );
  if (cancelWithId) {
    return { kind: 'cancel', id: cancelWithId[1].toUpperCase() };
  }
  if (/(batalkan|hapus|cancel|matikan)\s+(pengingat|jadwal|reminder)\b/.test(lower)) {
    return {
      error:
        'Sebutkan ID pengingatnya, misalnya "batalkan pengingat AB12". ' +
        'ID pengingat ada di balasan pembuatan dan /pengingat.',
    };
  }

  if (
    /(daftar|list|lihat|tampilkan)\s+(semua\s+)?(pengingat|jadwal|reminder)\b/.test(
      lower,
    ) ||
    /^pengingat(\s+saya)?\s*$/.test(lower) ||
    /pengingat\s+(apa saja|saya|di (grup|chat) ini)\b/.test(lower)
  ) {
    return { kind: 'list' };
  }

  const intent =
    /(tolong\s+)?(atur|buat|buatkan|set|pasang)\s+pengingat\b/.test(lower) ||
    /\b(ingatkan|ingatin)\b/.test(lower) ||
    /\bremind\s+me\b/.test(lower) ||
    /^pengingat\b/.test(lower) ||
    /\bpengingat\s+(besok|hari|nanti|tiap|setiap|dalam|tanggal|\d)/.test(lower);
  if (!intent) return null;

  const today = wibParts(nowMs);
  const timeToken = findTimeToken(lower);
  let fireAtMs = null;
  let repeat = { type: 'once' };

  const rel =
    lower.match(/dalam\s+(\d+)\s*(detik|menit|jam|hari)\b/) ||
    lower.match(/(\d+)\s*(detik|menit|jam|hari)\s+lagi\b/);
  if (/setengah\s+jam\s+lagi\b/.test(lower)) {
    fireAtMs = nowMs + 30 * 60 * 1000;
  } else if (/sejam\s+lagi\b/.test(lower)) {
    fireAtMs = nowMs + 60 * 60 * 1000;
  } else if (rel) {
    const mult = { detik: 1000, menit: 60000, jam: 3600000, hari: REMINDER_DAY_MS };
    fireAtMs = nowMs + parseInt(rel[1], 10) * mult[rel[2]];
  } else if (/(tiap|setiap)\s+hari\b/.test(lower) || /(tiap|setiap)\s+(pagi|siang|sore|malam)\b/.test(lower)) {
    repeat = { type: 'daily' };
    let { hour, minute } = timeToken || { hour: 7, minute: 0 };
    if (!timeToken) {
      const dp = lower.match(/(tiap|setiap)\s+(pagi|siang|sore|malam)\b/);
      if (dp) hour = REMINDER_DEFAULT_HOUR_BY_DAYPART[dp[2]];
    }
    fireAtMs = wibEpoch(today.year, today.month, today.day, hour, minute);
    if (fireAtMs <= nowMs) fireAtMs += REMINDER_DAY_MS;
  } else {
    const weekly = lower.match(
      /(?:tiap|setiap)\s+(senin|selasa|rabu|kamis|jumat|sabtu|minggu)(?:\s+(pagi|siang|sore|malam))?/,
    );
    if (weekly) {
      const weekday = REMINDER_WEEKDAYS[weekly[1]];
      repeat = { type: 'weekly', weekday };
      let { hour, minute } = timeToken || { hour: 7, minute: 0 };
      if (!timeToken && weekly[2]) {
        hour = REMINDER_DEFAULT_HOUR_BY_DAYPART[weekly[2]];
      }
      fireAtMs = nextWeekdayEpoch(nowMs, weekday, hour, minute);
    }
  }

  if (fireAtMs == null) {
    const hour = timeToken ? timeToken.hour : 7;
    const minute = timeToken ? timeToken.minute : 0;
    const monthDate = lower.match(
      /\b(\d{1,2})\s+(januari|februari|maret|april|mei|juni|juli|agustus|september|oktober|november|desember)(?:\s+(\d{4}))?\b/,
    );
    const numericDate = lower.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/);
    if (monthDate) {
      const day = parseInt(monthDate[1], 10);
      const month = REMINDER_MONTHS[monthDate[2]];
      let year = monthDate[3] ? parseInt(monthDate[3], 10) : today.year;
      fireAtMs = wibEpoch(year, month, day, hour, minute);
      const check = wibParts(fireAtMs);
      if (check.day !== day || check.month !== month) {
        return { error: 'Tanggalnya tidak valid (misalnya 30 Februari). ' + REMINDER_EXAMPLES };
      }
      if (!monthDate[3] && fireAtMs <= nowMs) {
        fireAtMs = wibEpoch(year + 1, month, day, hour, minute);
      }
    } else if (numericDate) {
      const day = parseInt(numericDate[1], 10);
      const month = parseInt(numericDate[2], 10) - 1;
      let year = today.year;
      if (numericDate[3]) {
        year = parseInt(numericDate[3], 10);
        if (year < 100) year += 2000;
      }
      if (month < 0 || month > 11) {
        return { error: 'Tanggalnya tidak valid. Formatnya hari/bulan, misalnya 25/12. ' + REMINDER_EXAMPLES };
      }
      fireAtMs = wibEpoch(year, month, day, hour, minute);
      const check = wibParts(fireAtMs);
      if (check.day !== day || check.month !== month) {
        return { error: 'Tanggalnya tidak valid. ' + REMINDER_EXAMPLES };
      }
      if (!numericDate[3] && fireAtMs <= nowMs) {
        fireAtMs = wibEpoch(year + 1, month, day, hour, minute);
      }
    } else if (/\bbesok\b/.test(lower)) {
      fireAtMs = wibEpoch(today.year, today.month, today.day + 1, hour, minute);
    } else if (/\bhari\s+ini\b/.test(lower)) {
      fireAtMs = wibEpoch(today.year, today.month, today.day, hour, minute);
    } else {
      const wd = lower.match(/\b(senin|selasa|rabu|kamis|jumat|sabtu|minggu)\b/);
      if (wd) {
        fireAtMs = nextWeekdayEpoch(nowMs, REMINDER_WEEKDAYS[wd[1]], hour, minute);
      } else if (timeToken) {
        fireAtMs = wibEpoch(today.year, today.month, today.day, hour, minute);
        if (fireAtMs <= nowMs) fireAtMs += REMINDER_DAY_MS;
      }
    }
  }

  if (fireAtMs == null) {
    return {
      error: 'Aku belum tahu waktunya. ' + REMINDER_EXAMPLES,
    };
  }
  const messageText = cleanReminderMessage(text);
  if (!messageText) {
    return {
      error: 'Isi pengingatnya belum ada. Sebutkan apa yang mau diingatkan. ' + REMINDER_EXAMPLES,
    };
  }
  if (repeat.type === 'once' && fireAtMs <= nowMs) {
    return {
      error:
        'Waktu itu sudah lewat. Coba besok atau jam lain, misalnya ' +
        '"besok jam 7".',
    };
  }
  return { kind: 'create', text: messageText, fireAtMs, repeat };
}

/**
 * Baca jadwal dari teks balasan konfirmasi Muse di chat (di atas kartu),
 * mis. "Siap, kuingatkan makan sekitar pukul 01.13 WIB, kira-kira 5 menit
 * lagi." atau "Siap, kuingatkan tes modal sekitar 5 menit lagi."
 * Waktu absolut ditafsirkan sebagai WIB hari ini; relatif dihitung dari
 * nowMs (saat balasan itu dibaca polling pertama kali). Mengembalikan
 * {nextFireAt} epoch ms atau null bila tidak ada info waktu.
 */
function parseAckSchedule(ackText, nowMs = Date.now()) {
  const s = String(ackText || '');
  let m = s.match(/pukul\s+(\d{1,2})[.:](\d{2})(?:[.:](\d{2}))?\s*WIB/i);
  if (m) {
    const p = wibParts(nowMs);
    let t =
      wibEpoch(p.year, p.month, p.day, +m[1], +m[2]) +
      (m[3] ? +m[3] * 1000 : 0);
    if (t < nowMs - 120000) t += REMINDER_DAY_MS;
    return { nextFireAt: t };
  }
  m = s.match(/(\d+)\s*menit lagi/i);
  if (m) return { nextFireAt: nowMs + +m[1] * 60000 };
  if (/setengah jam lagi/i.test(s)) return { nextFireAt: nowMs + 30 * 60000 };
  m = s.match(/(\d+)\s*jam lagi/i);
  if (m) return { nextFireAt: nowMs + +m[1] * 3600000 };
  return null;
}

const SCHEDULE_MONTHS_UTC = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};
const SCHEDULE_WEEKDAYS_UTC = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

/**
 * Baca jadwal berikutnya dari teks modal detail kartu terjadwal Muse
 * (hasil klik "View scheduled task" pada kartu di chat). Panel kanan
 * sengaja tidak dipakai: isinya tercampur tugas-tugas lain. Modal
 * menampilkan waktu dalam zona browser (UTC di sandbox), jadi waktu
 * absolut ditafsirkan sebagai UTC. Mengembalikan {nextFireAt} epoch
 * ms kandidat terawal di masa depan, atau null bila tidak terbaca.
 */
function parseScheduleTexts(schedule, nowMs = Date.now()) {
  const detailText = String(schedule?.scheduleDetail || '');
  const detailMain = detailText.split(/run history/i)[0];
  const combined = detailMain.replace(/,\s+(?=\d{1,2}:\d{2})/g, ' ');
  const nowDate = new Date(nowMs);
  const y = nowDate.getUTCFullYear();
  const mo = nowDate.getUTCMonth();
  const da = nowDate.getUTCDate();
  const hour12 = (h, ap) => {
    let hour = h;
    const suffix = String(ap || '').toLowerCase();
    if (suffix === 'pm' && hour < 12) hour += 12;
    else if (suffix === 'am' && hour === 12) hour = 0;
    return hour;
  };
  const candidates = [];
  const add = (epoch) => {
    if (Number.isFinite(epoch) && epoch > nowMs - 120000) {
      candidates.push(epoch);
    }
  };

  let m = combined.match(/\b(today|tomorrow)\s+at\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (m) {
    const addDays = m[1].toLowerCase() === 'tomorrow' ? 1 : 0;
    add(Date.UTC(y, mo, da + addDays, hour12(+m[2], m[4]), +m[3]));
  }
  m = combined.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/);
  if (m) add(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]));
  m = combined.match(
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:,?\s*(\d{4}))?\s*(?:at\s+)?(\d{1,2}):(\d{2})\s*(am|pm)?/i,
  );
  if (m) {
    add(
      Date.UTC(
        m[3] ? +m[3] : y,
        SCHEDULE_MONTHS_UTC[m[1].slice(0, 3).toLowerCase()],
        +m[2],
        hour12(+m[4], m[6]),
        +m[5],
      ),
    );
  }
  m = combined.match(
    /\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+(\d{4}))?\s*(?:at\s+)?(\d{1,2}):(\d{2})\s*(am|pm)?/i,
  );
  if (m) {
    add(
      Date.UTC(
        m[3] ? +m[3] : y,
        SCHEDULE_MONTHS_UTC[m[2].slice(0, 3).toLowerCase()],
        +m[1],
        hour12(+m[4], m[6]),
        +m[5],
      ),
    );
  }

  m = combined.match(
    /\bin\s+(\d+)\s+(mins?|minutes?|hours?|hrs?|days?)\b/i,
  );
  if (m) {
    const unit = m[2].toLowerCase();
    const mult = unit.startsWith('min')
      ? 60000
      : unit.startsWith('hour') || unit.startsWith('hr')
        ? 3600000
        : REMINDER_DAY_MS;
    candidates.push(nowMs + parseInt(m[1], 10) * mult);
  }

  m = combined.match(/every\s+day\s+at\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i);
  if (m) {
    let t = Date.UTC(y, mo, da, hour12(+m[1], m[3]), +m[2]);
    if (t <= nowMs) t += REMINDER_DAY_MS;
    candidates.push(t);
  }
  m = combined.match(
    /every\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+at\s+(\d{1,2}):(\d{2})\s*(am|pm)?/i,
  );
  if (m) {
    const weekday = SCHEDULE_WEEKDAYS_UTC[m[1].toLowerCase()];
    const delta = (weekday - nowDate.getUTCDay() + 7) % 7;
    let t = Date.UTC(y, mo, da + delta, hour12(+m[2], m[4]), +m[3]);
    if (t <= nowMs) t += 7 * REMINDER_DAY_MS;
    candidates.push(t);
  }

  if (!candidates.length) {
    const interval = combined.match(
      /every\s+(\d+)\s+(minutes?|hours?|days?)\b/i,
    );
    const lastRun = detailText
      .split(/run history/i)[1]
      ?.match(/(\d{1,2}):(\d{2})\s*(am|pm)/i);
    if (interval && lastRun) {
      const unit = interval[2].toLowerCase();
      const step =
        (unit.startsWith('min')
          ? 60000
          : unit.startsWith('hour')
            ? 3600000
            : REMINDER_DAY_MS) * parseInt(interval[1], 10);
      let base = Date.UTC(
        y,
        mo,
        da,
        hour12(+lastRun[1], lastRun[3]),
        +lastRun[2],
      );
      if (base > nowMs) base -= REMINDER_DAY_MS;
      let t = base + step;
      while (t <= nowMs) t += step;
      candidates.push(t);
    }
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => a - b);
  return { nextFireAt: candidates[0] };
}

module.exports = {
  digitsOnly,
  parseReminderRequest,
  parseAckSchedule,
  parseScheduleTexts,
  isAnimatedWebp,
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
  stripLeadingProcessNarration,
  nextPauseBoundaryMs,
  KNOWN_COMMANDS,
  parseCommand,
  sanitizeFilename,
  chunkText,
};
