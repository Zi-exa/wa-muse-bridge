'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildPrompt } = require('../src/muse');
const { config } = require('../src/config');

test('buildPrompt menaruh job id unik di awal prompt', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-prompt-'));
  try {
    const source = path.join(dir, 'teks-sumber.txt');
    const out = path.join(dir, 'jawaban.md');
    fs.writeFileSync(source, 'Halo dunia dari file sumber.', 'utf8');

    const chatPrompt = buildPrompt({
      jobId: 'job-uji-123',
      intent: 'chat',
      sourceFileAbs: source,
      outputAbs: out,
      userText: 'Apa kabar?',
      sourceKind: 'text',
      groupJid: '123456@g.us',
    });
    const chatText = fs.readFileSync(chatPrompt, 'utf8');
    assert.ok(chatText.startsWith('Job job-uji-123:'));
    assert.ok(chatText.includes('Halo dunia dari file sumber.'));
    assert.ok(chatText.includes('Apa kabar?'));

    const taskPrompt = buildPrompt({
      jobId: 'job-uji-456',
      intent: 'task',
      sourceFileAbs: source,
      outputAbs: out,
      userText: 'ringkas file ini',
      sourceKind: 'file',
      groupJid: '123456@g.us',
      skillName: 'ringkas-file',
    });
    const taskText = fs.readFileSync(taskPrompt, 'utf8');
    assert.ok(taskText.startsWith('Job job-uji-456:'));
    if (config.brain === 'browser') {
      assert.ok(taskText.includes('=== SKILL (ikuti sepenuhnya) ==='));
      assert.ok(taskText.includes('# Ringkas File'));
      assert.ok(
        taskText.includes(
          'Jangan membuka hasil dengan kalimat proses seperti "Saya akan membaca file..."',
        ),
      );
      assert.ok(
        taskText.includes('Mulai file output langsung dengan "**Ringkasan singkat**"'),
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
