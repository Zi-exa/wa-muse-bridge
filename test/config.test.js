'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { config } = require('../src/config');

test('nilai numerik config tetap berupa number (bukan boolean)', () => {
  assert.equal(typeof config.browserIdleSeconds, 'number');
  assert.equal(typeof config.offlineMessageGraceSeconds, 'number');
  assert.equal(typeof config.maxQueueSize, 'number');
  assert.equal(typeof config.jobRetentionDays, 'number');
  assert.equal(typeof config.joinApprovalMinutes, 'number');
  assert.equal(typeof config.jobTimeoutMs, 'number');
  assert.equal(typeof config.maxFileBytes, 'number');
  assert.ok(config.browserIdleSeconds >= 0);
});
