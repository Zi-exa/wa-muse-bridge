'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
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
  normalizeNumber,
  isAnimatedWebp,
} = require('../src/util');

test('detectIntent mengenali perintah ringkas', () => {
  assert.equal(detectIntent('tolong simpulkan file ini'), 'summarize');
  assert.equal(detectIntent('@bot ringkas file ini dong'), 'summarize');
});

test('detectIntent mengenali perintah humanisasi', () => {
  assert.equal(
    detectIntent('file ini kalimatnya AI banget tolong dibuat lebih humanis'),
    'humanize',
  );
  assert.equal(detectIntent('/humanisasi file ini'), 'humanize');
});

test('detectIntent mengembalikan null untuk chat biasa', () => {
  assert.equal(detectIntent('besok rapat jam berapa?'), null);
});

test('sanitizeFilename membuang path traversal', () => {
  assert.equal(sanitizeFilename('../../etc/passwd.pdf'), 'passwd.pdf');
  assert.equal(sanitizeFilename('a/b\\c:d*e?.docx'), 'c_d_e_.docx');
  assert.equal(sanitizeFilename(''), 'file');
});

test('chunkText memecah teks panjang tanpa melebihi batas', () => {
  const text = Array.from({ length: 50 }, (_, i) => `Paragraf ${i} ` + 'x'.repeat(200)).join('\n\n');
  const chunks = chunkText(text, 1000);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 1000);
  assert.ok(chunks.join('\n\n').includes('Paragraf 49'));
});

test('extractInlineText membuang perintah dan menyisakan teks', () => {
  assert.equal(extractInlineText('@6281111111111 tolong simpulkan file ini'), '');
  assert.equal(
    extractInlineText('bot, buat lebih humanis: Halo dunia apa kabar.'),
    'Halo dunia apa kabar.',
  );
  assert.equal(extractInlineText('@bot apa itu fotosintesis?'), 'apa itu fotosintesis?');
  assert.equal(extractInlineText('muse, apa itu fotosintesis?'), 'apa itu fotosintesis?');
  assert.equal(extractInlineText('lekto, apa itu fotosintesis?'), 'apa itu fotosintesis?');
});

test('parseCommand membaca perintah dan argumennya', () => {
  assert.deepEqual(parseCommand('/new'), { name: 'new', args: '' });
  assert.deepEqual(parseCommand('@lekto /new'), { name: 'new', args: '' });
  assert.deepEqual(parseCommand('@6281111111111 /status'), {
    name: 'status',
    args: '',
  });
  assert.deepEqual(
    parseCommand('@lekto /skill humanisasi-file baris 1\nbaris 2'),
    { name: 'skill', args: 'humanisasi-file baris 1\nbaris 2' },
  );
  assert.equal(parseCommand('@lekto tolong simpulkan file ini'), null);
  assert.equal(parseCommand('halo semua'), null);
  assert.ok(KNOWN_COMMANDS.has('status'));
  assert.ok(!KNOWN_COMMANDS.has('tidakada'));
});

test('stripBotAddress hanya membuang mention/sapaan, bukan kata perintah', () => {
  assert.equal(stripBotAddress('@11111111111111'), '');
  assert.equal(stripBotAddress('@lekto'), '');
  assert.equal(
    stripBotAddress('@lekto ringkas file ini'),
    'ringkas file ini',
  );
  assert.equal(
    stripBotAddress('@11111111111111 buatkan gambar kucing'),
    'buatkan gambar kucing',
  );
});

test('unwrapMessage membuka wrapper ephemeral/viewOnce/document', () => {
  const inner = { documentMessage: { fileName: 'a.pdf' } };
  assert.deepEqual(
    unwrapMessage({
      ephemeralMessage: { message: { viewOnceMessageV2: { message: inner } } },
    }),
    inner,
  );
  assert.deepEqual(
    unwrapMessage({ documentWithCaptionMessage: { message: inner } }),
    inner,
  );
  assert.equal(unwrapMessage(null), null);
});

test('messageTimestampSeconds membaca number, milidetik, dan Long', () => {
  assert.equal(messageTimestampSeconds(1766400000), 1766400000);
  assert.equal(messageTimestampSeconds(1766400000000), 1766400000);
  assert.equal(messageTimestampSeconds({ toNumber: () => 1766400001 }), 1766400001);
  assert.equal(messageTimestampSeconds({ low: 1766400002, high: 0 }), 1766400002);
  assert.equal(messageTimestampSeconds(0), 0);
  assert.equal(messageTimestampSeconds(undefined), 0);
});

test('isStaleMessage menolak replay lama, menerima pesan baru', () => {
  const now = 1766400000;
  assert.equal(isStaleMessage(now - 10, now, 180), false);
  assert.equal(isStaleMessage(now - 600, now, 180), true);
  // Tanpa timestamp: hanya ditolak bila requireTimestamp (riwayat append).
  assert.equal(isStaleMessage(undefined, now, 180), false);
  assert.equal(
    isStaleMessage(undefined, now, 180, { requireTimestamp: true }),
    true,
  );
});

test('getQuotedMessage membuka wrapper quote dan caption media', () => {
  const quotedInner = { documentMessage: { fileName: 'laporan.pdf' } };
  assert.deepEqual(
    getQuotedMessage({
      extendedTextMessage: {
        text: 'ringkas ini',
        contextInfo: {
          quotedMessage: { ephemeralMessage: { message: quotedInner } },
        },
      },
    }),
    quotedInner,
  );
  // Quote menempel di caption gambar (bukan extendedTextMessage).
  assert.deepEqual(
    getQuotedMessage({
      imageMessage: {
        caption: 'lihat ini',
        contextInfo: { quotedMessage: quotedInner },
      },
    }),
    quotedInner,
  );
  assert.equal(
    getQuotedMessage({ conversation: 'halo tanpa quote' }),
    null,
  );
});

test('getMentionedJids membaca mention di teks dan caption media', () => {
  const mentionedJid = ['11111111111111@s.whatsapp.net'];
  assert.deepEqual(
    getMentionedJids({
      extendedTextMessage: {
        text: '@11111111111111 halo',
        contextInfo: { mentionedJid },
      },
    }),
    mentionedJid,
  );
  assert.deepEqual(
    getMentionedJids({
      imageMessage: {
        caption: '@11111111111111 lihat gambar',
        contextInfo: { mentionedJid },
      },
    }),
    mentionedJid,
  );
  assert.deepEqual(getMentionedJids({ conversation: 'tanpa mention' }), []);
});

test('normalizeNumber mengubah 0 di depan menjadi 62', () => {
  assert.equal(normalizeNumber('0812-3456-7890'), '6281234567890');
  assert.equal(normalizeNumber('+6281234567890'), '6281234567890');
});

test('looksLikeStatusReply membedakan konfirmasi dari hasil nyata', () => {
  // Balasan status/konfirmasi -> true
  assert.equal(looksLikeStatusReply('Ini versi yang sudah dibuat lebih humanis.'), true);
  assert.equal(looksLikeStatusReply('Ini file DOCX yang sudah dibuat lebih humanis.'), true);
  assert.equal(looksLikeStatusReply('File-nya sudah jadi dan terlampir di bawah ini.'), true);
  assert.equal(looksLikeStatusReply('Sudah, file PDF-nya sudah dirapikan.'), true);
  assert.equal(looksLikeStatusReply(''), true);
  // Jawaban pendek biasa -> false
  assert.equal(looksLikeStatusReply('Halo!'), false);
  assert.equal(looksLikeStatusReply('Tokyo.'), false);
  // Ringkasan pendek yang isinya nyata -> false (bukan status)
  assert.equal(
    looksLikeStatusReply(
      'Dokumen ini membahas arsitektur sistem terdistribusi pada bank digital, termasuk pembagian layanan dan basis data.',
    ),
    false,
  );
  // Ringkasan terstruktur -> false walau diawali "Ini"
  assert.equal(
    looksLikeStatusReply('Ini ringkasannya:\n- poin satu\n- poin dua'),
    false,
  );
  assert.equal(
    looksLikeStatusReply('**Ringkasan singkat**\nDokumen membahas arsitektur.'),
    false,
  );
  // Hasil nyata yang kebetulan diawali kata "Hasil" bukan status.
  assert.equal(
    looksLikeStatusReply('Hasil: dokumen ini membahas arsitektur layanan.'),
    false,
  );
  assert.equal(
    looksLikeStatusReply('Hasil ringkasan: dokumen membahas arsitektur.'),
    false,
  );
  // Konfirmasi yang benar-benar status tetap terdeteksi.
  assert.equal(looksLikeStatusReply('Hasilnya sudah saya buat.'), true);
  assert.equal(looksLikeStatusReply('Hasilnya ada di lampiran.'), true);
  assert.equal(looksLikeStatusReply('Hasil:'), true);
});

test('stripLeadingProcessNarration membuang narasi proses di awal ringkasan', () => {
  assert.equal(
    stripLeadingProcessNarration(
      'Saya akan membaca file terlampir untuk membuat ringkasannya.\n\nRingkasan singkat\nIsi dokumen.',
    ),
    'Ringkasan singkat\nIsi dokumen.',
  );
  assert.equal(
    stripLeadingProcessNarration(
      'Saya akan membaca file PDF yang terlampir untuk diringkas.\n\n**Ringkasan singkat**\nIsi.',
    ),
    '**Ringkasan singkat**\nIsi.',
  );
  // Varian nyata dari Muse: "Saya baca file terlampir untuk diringkas..."
  assert.equal(
    stripLeadingProcessNarration(
      'Saya baca file terlampir untuk diringkas sesuai format skill.\n\nRingkasan singkat\nIsi.',
    ),
    'Ringkasan singkat\nIsi.',
  );
  assert.equal(
    stripLeadingProcessNarration(
      'Saya sudah membaca file PDF ini untuk diringkas.\n\n**Ringkasan**\nIsi.',
    ),
    '**Ringkasan**\nIsi.',
  );
  assert.equal(
    stripLeadingProcessNarration(
      'Meringkas file terlampir untukmu.\n\nRingkasan singkat\nIsi.',
    ),
    'Ringkasan singkat\nIsi.',
  );
  assert.equal(
    stripLeadingProcessNarration(
      'Berikut ringkasan file terlampir:\n\n**Ringkasan singkat**\nIsi.',
    ),
    '**Ringkasan singkat**\nIsi.',
  );
  // Paragraf pembuka yang benar-benar isi tidak dibuang.
  assert.equal(
    stripLeadingProcessNarration(
      'Dokumen ini meringkas laporan keuangan tahunan.\n\nPendapatan naik 12%.',
    ),
    'Dokumen ini meringkas laporan keuangan tahunan.\n\nPendapatan naik 12%.',
  );
  // Teks pengguna/hasil biasa tidak berubah.
  assert.equal(
    stripLeadingProcessNarration(
      'Teknologi informasi kini berkembang cepat.\n\nParagraf kedua.',
    ),
    'Teknologi informasi kini berkembang cepat.\n\nParagraf kedua.',
  );
  // Tanpa baris kosong pemisah, jangan dihapus.
  assert.equal(
    stripLeadingProcessNarration(
      'Saya akan membaca file ini.\nIni baris berikutnya.',
    ),
    'Saya akan membaca file ini.\nIni baris berikutnya.',
  );
  // Heading markdown tidak dianggap narasi proses.
  assert.equal(
    stripLeadingProcessNarration('# Saya akan membaca file\n\nIsi.'),
    '# Saya akan membaca file\n\nIsi.',
  );
});

test('nextPauseBoundaryMs mengikuti jadwal pause siklus 100 menit', () => {
  // 22:34 → jadwal pause berikutnya 23:20 (kelipatan 100 menit sejak 00:00).
  assert.equal(
    nextPauseBoundaryMs(Date.parse('2026-12-23T22:34:30Z')),
    Date.parse('2026-12-23T23:20:00Z'),
  );
  // 23:20 tepat → jadwal berikutnya 00:00 hari berikutnya (reset harian).
  assert.equal(
    nextPauseBoundaryMs(Date.parse('2026-12-23T23:20:00Z')),
    Date.parse('2026-12-24T00:00:00Z'),
  );
  assert.equal(
    nextPauseBoundaryMs(Date.parse('2026-12-23T23:59:59Z')),
    Date.parse('2026-12-24T00:00:00Z'),
  );
  // 00:00 tepat → 01:40; 01:39:59 → 01:40.
  assert.equal(
    nextPauseBoundaryMs(Date.parse('2026-12-24T00:00:00Z')),
    Date.parse('2026-12-24T01:40:00Z'),
  );
  assert.equal(
    nextPauseBoundaryMs(Date.parse('2026-12-24T01:39:59Z')),
    Date.parse('2026-12-24T01:40:00Z'),
  );
  // 21:40 → 23:20.
  assert.equal(
    nextPauseBoundaryMs(Date.parse('2026-12-23T21:40:00Z')),
    Date.parse('2026-12-23T23:20:00Z'),
  );
  // Pergantian tahun tetap mengikuti jadwal UTC.
  assert.equal(
    nextPauseBoundaryMs(Date.parse('2026-12-31T23:59:59Z')),
    Date.parse('2027-01-01T00:00:00Z'),
  );
});

test('isAnimatedWebp mengenali header VP8X animasi dan statis', () => {
  const header = (flags) => {
    const buf = Buffer.alloc(21);
    buf.write('RIFF', 0, 'latin1');
    buf.write('WEBP', 8, 'latin1');
    buf.write('VP8X', 12, 'latin1');
    buf[20] = flags;
    return buf;
  };
  assert.equal(isAnimatedWebp(header(0x02)), true);
  assert.equal(isAnimatedWebp(header(0x12)), true);
  assert.equal(isAnimatedWebp(header(0x00)), false);
  assert.equal(isAnimatedWebp(header(0x10)), false);
  // Bukan WebP / buffer pendek / kosong.
  assert.equal(isAnimatedWebp(Buffer.from('bukan gambar sama sekali')), false);
  assert.equal(isAnimatedWebp(Buffer.alloc(5)), false);
  assert.equal(isAnimatedWebp(null), false);
});
