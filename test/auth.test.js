import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  hashPassword,
  verifyPassword,
  newSessionSecret,
  createSessionToken,
  verifySessionToken,
  parseCookies,
} from '../src/auth.js';

test('password hash verifies the right password and rejects others', () => {
  const hash = hashPassword('correct horse');
  assert.equal(verifyPassword('correct horse', hash), true);
  assert.equal(verifyPassword('wrong', hash), false);
  assert.equal(verifyPassword('', hash), false);
});

test('session token is valid with its own secret only', () => {
  const secret = newSessionSecret();
  const token = createSessionToken(secret);
  assert.equal(verifySessionToken(token, secret), true);
  assert.equal(verifySessionToken(token, newSessionSecret()), false);
  assert.equal(verifySessionToken('garbage', secret), false);
  assert.equal(verifySessionToken('', secret), false);
});

test('expired session token is rejected', () => {
  const secret = newSessionSecret();
  // Forge an already-expired expiry but sign it correctly: still rejected.
  const past = String(Date.now() - 1000);
  const sig = createHmac('sha256', secret).update(past).digest('hex');
  assert.equal(verifySessionToken(`${past}.${sig}`, secret), false);
});

test('parseCookies splits a cookie header', () => {
  const cookies = parseCookies('a=1; hub_session=xyz; b=two');
  assert.equal(cookies.hub_session, 'xyz');
  assert.equal(cookies.a, '1');
  assert.equal(cookies.b, 'two');
});
