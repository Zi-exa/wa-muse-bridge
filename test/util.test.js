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
  KNOWN_COMMANDS,
  parseCommand,
  sanitizeFilename,
  chunkText,
  normalizeNumber,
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
});
