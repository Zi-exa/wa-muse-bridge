'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../src/reminders');

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminders-test-'));
  return createStore(path.join(dir, 'reminders.json'));
}

test('store membuat, mendaftar per chat, dan membatalkan pengingat', () => {
  const store = tempStore();
  const a = store.create({
    jid: '111@g.us',
    text: 'deadline tugas',
    creatorIds: ['62812'],
    nextFireAt: 1000000,
    repeat: { type: 'once' },
  });
  const b = store.create({
    jid: '222@g.us',
    text: 'chat lain',
    nextFireAt: 2000000,
    repeat: { type: 'daily' },
  });
  assert.match(a.id, /^[0-9A-F]{4}$/);
  assert.notEqual(a.id, b.id);
  assert.deepEqual(
    store.listByJid('111@g.us').map((r) => r.id),
    [a.id],
  );
  assert.equal(store.getById(a.id.toLowerCase()).text, 'deadline tugas');
  assert.equal(store.cancel(a.id).id, a.id);
  assert.equal(store.getById(a.id), null);
  assert.equal(store.cancel('ZZZZ'), null);
});

test('store due/complete: sekali jalan hilang, berulang dimajukan', () => {
  const store = tempStore();
  const fire = Date.parse('2026-12-25T07:00:00+07:00');
  const once = store.create({
    jid: '111@g.us',
    text: 'sekali',
    nextFireAt: fire,
    repeat: { type: 'once' },
  });
  const daily = store.create({
    jid: '111@g.us',
    text: 'harian',
    nextFireAt: fire,
    repeat: { type: 'daily' },
  });
  assert.deepEqual(store.due(fire - 1), []);
  assert.equal(store.due(fire).length, 2);

  store.complete(once.id, fire);
  assert.equal(store.getById(once.id), null);

  const advanced = store.complete(daily.id, fire + 2 * 86400000 + 5);
  assert.equal(advanced.nextFireAt, fire + 3 * 86400000);
  assert.deepEqual(store.due(fire + 2 * 86400000 + 5), []);
  assert.equal(store.due(fire + 3 * 86400000).length, 1);
});

test('store persisten antar instance (file yang sama)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminders-test-'));
  const file = path.join(dir, 'reminders.json');
  const first = createStore(file);
  const r = first.create({
    jid: '111@g.us',
    text: 'tetap ada',
    nextFireAt: 123,
    repeat: { type: 'once' },
  });
  const second = createStore(file);
  assert.equal(second.getById(r.id).text, 'tetap ada');
  assert.equal(second.load().length, 1);
});
