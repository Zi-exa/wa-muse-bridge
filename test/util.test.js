'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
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
  normalizeNumber,
  isAnimatedWebp,
  parseReminderRequest,
  parseAckSchedule,
  parseScheduleTexts,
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

test('parseReminderRequest membaca pengingat sekali jalan (WIB)', () => {
  const now = Date.parse('2026-12-24T10:00:00+07:00'); // Kamis 10:00 WIB
  const r = parseReminderRequest(
    'ingatkan saya besok jam 7 deadline tugas ini',
    now,
  );
  assert.equal(r.kind, 'create');
  assert.equal(r.text, 'deadline tugas ini');
  assert.equal(r.repeat.type, 'once');
  assert.equal(r.fireAtMs, Date.parse('2026-12-25T07:00:00+07:00'));

  const r2 = parseReminderRequest(
    'atur pengingat besok jam 7 deadline tugas ini',
    now,
  );
  assert.equal(r2.text, 'deadline tugas ini');
  assert.equal(r2.fireAtMs, r.fireAtMs);

  const r3 = parseReminderRequest('ingatkan saya jam 15.30 rapat RT', now);
  assert.equal(r3.text, 'rapat RT');
  assert.equal(r3.fireAtMs, Date.parse('2026-12-24T15:30:00+07:00'));

  const r4 = parseReminderRequest(
    'pengingat tanggal 25 desember 2026 jam 9 presentasi client',
    now,
  );
  assert.equal(r4.text, 'presentasi client');
  assert.equal(r4.fireAtMs, Date.parse('2026-12-25T09:00:00+07:00'));
});

test('parseReminderRequest membaca relatif, harian, dan mingguan', () => {
  const now = Date.parse('2026-12-24T10:00:00+07:00');
  const rel = parseReminderRequest(
    'tolong ingatkan dalam 30 menit air mendidih',
    now,
  );
  assert.equal(rel.text, 'air mendidih');
  assert.equal(rel.fireAtMs, now + 30 * 60 * 1000);
  assert.equal(rel.repeat.type, 'once');

  const rel2 = parseReminderRequest('ingatkan saya 2 jam lagi jemput anak', now);
  assert.equal(rel2.fireAtMs, now + 2 * 3600000);

  const daily = parseReminderRequest(
    'ingatkan tiap hari jam 6 pagi olahraga',
    now,
  );
  assert.equal(daily.text, 'olahraga');
  assert.deepEqual(daily.repeat, { type: 'daily' });
  // Jam 6 hari ini sudah lewat -> besok 06:00.
  assert.equal(daily.fireAtMs, Date.parse('2026-12-25T06:00:00+07:00'));

  const weekly = parseReminderRequest(
    'ingatkan setiap senin jam 8 apel pagi',
    now,
  );
  assert.equal(weekly.text, 'apel pagi');
  assert.deepEqual(weekly.repeat, { type: 'weekly', weekday: 1 });
  assert.equal(weekly.fireAtMs, Date.parse('2026-12-28T08:00:00+07:00'));

  const weeklyDefault = parseReminderRequest(
    'ingatkan tiap senin pagi senam',
    now,
  );
  assert.equal(weeklyDefault.text, 'senam');
  assert.equal(
    weeklyDefault.fireAtMs,
    Date.parse('2026-12-28T07:00:00+07:00'),
  );
});

test('parseReminderRequest menolak waktu lewat dan yang bukan perintah', () => {
  const now = Date.parse('2026-12-24T10:00:00+07:00');
  const past = parseReminderRequest('ingatkan hari ini jam 7 sudah lewat', now);
  assert.match(past.error, /sudah lewat/);

  const noTime = parseReminderRequest('ingatkan saya deadline tugas', now);
  assert.match(noTime.error, /belum tahu waktunya/);

  const noText = parseReminderRequest('ingatkan saya besok jam 7', now);
  assert.match(noText.error, /Isi pengingatnya belum ada/);

  assert.equal(parseReminderRequest('apa itu pengingat?', now), null);
  assert.equal(parseReminderRequest('jelaskan fotosintesis', now), null);
  assert.equal(parseReminderRequest('', now), null);
});

test('parseReminderRequest membaca daftar dan batalkan pengingat', () => {
  const now = Date.parse('2026-12-24T10:00:00+07:00');
  assert.deepEqual(parseReminderRequest('daftar pengingat', now), {
    kind: 'list',
  });
  assert.deepEqual(parseReminderRequest('batalkan pengingat AB12', now), {
    kind: 'cancel',
    id: 'AB12',
  });
  assert.match(
    parseReminderRequest('hapus pengingat', now).error,
    /Sebutkan ID/,
  );
});

test('getQuotedParticipant mengenali pengirim pesan yang di-quote', () => {
  const replyText = {
    extendedTextMessage: {
      text: 'ingatkan saya besok jam 7 juga',
      contextInfo: {
        stanzaId: 'ABC123',
        participant: '6285600618255@s.whatsapp.net',
        quotedMessage: { conversation: 'pesan bot' },
      },
    },
  };
  assert.equal(
    getQuotedParticipant(replyText),
    '6285600618255@s.whatsapp.net',
  );

  const replyImage = {
    imageMessage: {
      caption: 'jelaskan ini',
      contextInfo: {
        participant: '36082137735409@lid',
        quotedMessage: { imageMessage: {} },
      },
    },
  };
  assert.equal(getQuotedParticipant(replyImage), '36082137735409@lid');

  const ephemeralReply = {
    ephemeralMessage: { message: replyText },
  };
  assert.equal(
    getQuotedParticipant(ephemeralReply),
    '6285600618255@s.whatsapp.net',
  );
  assert.equal(getQuotedStanzaId(replyText), 'ABC123');
  assert.equal(getQuotedStanzaId(replyImage), null);
  assert.equal(getQuotedStanzaId({ conversation: 'halo' }), null);

  // Bukan balasan: teks biasa dan contextInfo tanpa participant.
  assert.equal(getQuotedParticipant({ conversation: 'halo' }), null);
  assert.equal(
    getQuotedParticipant({
      extendedTextMessage: { text: 'halo', contextInfo: { stanzaId: 'X' } },
    }),
    null,
  );
  assert.equal(getQuotedParticipant(null), null);
});

test('parseAckSchedule membaca jam absolut dan relatif dari balasan Muse', () => {
  const now = Date.parse('2026-12-24T11:31:00+07:00'); // 11:31 WIB
  // Absolut dengan label WIB (format balasan Muse di chat).
  assert.equal(
    parseAckSchedule(
      'Siap, kuingatkan makan sekitar pukul 01.13 WIB, kira-kira 5 menit lagi.',
      Date.parse('2026-12-25T01:08:00+07:00'),
    )?.nextFireAt,
    Date.parse('2026-12-25T01:13:00+07:00'),
  );
  // Relatif "X menit lagi" dihitung dari waktu baca.
  assert.equal(
    parseAckSchedule('Siap, kuingatkan tes modal sekitar 5 menit lagi.', now)
      ?.nextFireAt,
    now + 5 * 60000,
  );
  assert.equal(
    parseAckSchedule('Siap, kuingatkan alarm 2 jam lagi.', now)?.nextFireAt,
    now + 2 * 3600000,
  );
  // Tanpa info waktu.
  assert.equal(parseAckSchedule('Siap, kuingatkan ya.', now), null);
  assert.equal(parseAckSchedule('', now), null);
  assert.equal(parseAckSchedule(null, now), null);
});

test('parseScheduleTexts membaca modal detail kartu terjadwal (UTC)', () => {
  const now = Date.parse('2026-12-24T04:20:00Z');
  // Absolut dari modal (format browser sandbox UTC).
  assert.equal(
    parseScheduleTexts(
      {
        schedulePanel: 'Pengingat\nin 9 min\nOnce',
        scheduleDetail: 'Pengingat\nDec 24, 2026 at 11:31 am\nPermissions',
      },
      now,
    )?.nextFireAt,
    Date.parse('2026-12-24T11:31:00Z'),
  );
  // Panel saja tidak dipakai (tercampur tugas lain): tanpa detail = null.
  assert.equal(
    parseScheduleTexts(
      { schedulePanel: 'Pengingat\nin 5 min\nOnce', scheduleDetail: '' },
      now,
    ),
    null,
  );
  // Relatif di dalam detail tetap terbaca.
  assert.equal(
    parseScheduleTexts({ schedulePanel: '', scheduleDetail: 'in 5 min' }, now)
      ?.nextFireAt,
    now + 5 * 60000,
  );
  // Kadens dari riwayat jalan terakhir.
  assert.equal(
    parseScheduleTexts(
      {
        schedulePanel: '',
        scheduleDetail:
          'Claude Pro invite hunter tiap 5 menit\nEvery 5 minutes\nRun history\nSucceeded 4:18 AM',
      },
      now,
    )?.nextFireAt,
    Date.parse('2026-12-24T04:23:00Z'),
  );
});
