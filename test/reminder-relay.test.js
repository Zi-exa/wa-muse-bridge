'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRelayStore } = require('../src/reminder-relay');

test('relay store menandai fingerprint terkirim dan persisten', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-relay-test-'));
  const file = path.join(dir, 'reminder-relay.json');
  const store = createRelayStore(file);
  assert.equal(store.has('ABC123'), false);
  store.mark('ABC123');
  assert.equal(store.has('ABC123'), true);
  assert.equal(store.has('DEF456'), false);

  const reopened = createRelayStore(file);
  assert.equal(reopened.has('ABC123'), true);
  assert.match(reopened.list().ABC123, /^\d{4}-\d{2}-\d{2}T/);
});

test('relay store kosong untuk file yang belum ada/rusak', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-relay-test-'));
  const missing = createRelayStore(path.join(dir, 'belum.json'));
  assert.equal(missing.has('ABC123'), false);
  const brokenFile = path.join(dir, 'rusak.json');
  fs.writeFileSync(brokenFile, '{ini bukan json');
  const broken = createRelayStore(brokenFile);
  assert.equal(broken.has('ABC123'), false);
  broken.mark('ABC123');
  assert.equal(broken.has('ABC123'), true);
});

test('relay store menyimpan watch jadwal kartu pending dan persisten', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-relay-test-'));
  const file = path.join(dir, 'reminder-relay.json');
  const store = createRelayStore(file);
  store.setWatch('WATCH1', {
    threadUrl: 'https://muse.ai/thread/abc',
    jid: '111@g.us',
    title: 'Pengingat minum',
    pendingMessage: '',
    nextFireAt: 123456789,
  });
  const watch = store.getWatch('WATCH1');
  assert.equal(watch.title, 'Pengingat minum');
  assert.equal(watch.nextFireAt, 123456789);
  assert.equal(watch.key, 'WATCH1');
  assert.match(watch.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(store.listWatches().length, 1);

  // Update parsial mempertahankan field lama.
  store.setWatch('WATCH1', { nextFireAt: 999 });
  assert.equal(store.getWatch('WATCH1').title, 'Pengingat minum');
  assert.equal(store.getWatch('WATCH1').nextFireAt, 999);

  const reopened = createRelayStore(file);
  assert.equal(reopened.listWatches().length, 1);
  assert.equal(reopened.deleteWatch('WATCH1'), true);
  assert.equal(reopened.getWatch('WATCH1'), null);
  assert.equal(reopened.deleteWatch('WATCH1'), false);
});

test('relay store menyimpan baseline bubble terakhir per thread', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminder-relay-test-'));
  const file = path.join(dir, 'reminder-relay.json');
  const store = createRelayStore(file);
  const thread = 'https://muse.ai/thread/abc';
  assert.equal(store.getThreadState(thread), null);
  store.setThreadState(thread, { jid: '111@g.us', lastBubble: 'Pengingat: x' });
  assert.equal(store.getThreadState(thread).lastBubble, 'Pengingat: x');
  store.setThreadState(thread, { lastBubble: 'Pengingat: y' });
  assert.equal(store.getThreadState(thread).jid, '111@g.us');
  assert.equal(store.getThreadState(thread).lastBubble, 'Pengingat: y');

  const reopened = createRelayStore(file);
  assert.equal(reopened.getThreadState(thread).lastBubble, 'Pengingat: y');
});
