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
