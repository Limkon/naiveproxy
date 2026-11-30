import test from 'node:test';
import assert from 'node:assert/strict';
import { hostname, publicIPv4, targetAllowed, resolvePublic, authenticated } from '../src/policy.mjs';

const env = { ALLOWED_HOSTS: 'example.com, static.example.com', ALLOWED_PORTS: '443,80' };
test('exact host/port allowlist is default-deny and rejects IPs and suffix tricks', () => {
  assert.ok(targetAllowed('EXAMPLE.com', 443, env));
  assert.ok(targetAllowed('static.example.com', 80, env));
  for (const host of ['example.com.evil.test', 'sub.example.com', '127.0.0.1', '[::1]',
    'localhost', 'example.com.', 'example.com@evil.test', 'example.com/path', '*.example.com',
    '-x.example.com', 'example..com', ' example.com', 'é.example.com', '2130706433']) {
    assert.equal(targetAllowed(host, 443, env), false, host);
  }
  assert.equal(targetAllowed('example.com', 443, {}), false);
  for (const port of [0, -1, 65536, 22, '443', 1.5]) assert.equal(targetAllowed('example.com', port, env), false);
  assert.equal(hostname('xn--bcher-kva.example'), 'xn--bcher-kva.example');
});

test('rejects private, mapped, reserved, malformed and ambiguous IPv4 addresses', () => {
  for (const ip of ['0.1.2.3', '10.1.2.3', '127.0.0.1', '100.64.0.1', '169.254.169.254',
    '172.16.0.1', '192.168.0.1', '192.0.0.1', '192.0.2.1', '198.18.0.1',
    '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255', '::ffff:127.0.0.1',
    '0177.0.0.1', '0x7f.0.0.1', '1.2.3', '256.1.1.1', '1.2.3.-1']) {
    assert.equal(publicIPv4(ip), false, ip);
  }
  assert.equal(publicIPv4('93.184.215.14'), true);
  assert.equal(publicIPv4('1.1.1.1'), true);
});

test('DNS pinning only returns validated A records; mixed private answers fail', async () => {
  const fake = addresses => async (url, options) => {
    assert.equal(url.hostname, 'cloudflare-dns.com');
    assert.equal(url.searchParams.get('name'), 'example.com');
    assert.equal(options.redirect, 'error');
    return Response.json({ Status: 0, Answer: [
      { type: 5, data: 'canonical.example.com' }, ...addresses.map(data => ({ type: 1, data })),
    ] });
  };
  assert.equal(await resolvePublic('example.com', fake(['1.1.1.1'])), '1.1.1.1');
  await assert.rejects(resolvePublic('example.com', fake(['1.1.1.1', '127.0.0.1'])));
  await assert.rejects(resolvePublic('example.com', fake([])));
  await assert.rejects(resolvePublic('example.com', async () => new Response('', { status: 500 })));
  await assert.rejects(resolvePublic('127.0.0.1', fake(['1.1.1.1'])));
});

test('token validation fails closed for missing, short and incorrect secrets', async () => {
  const secret = 'a'.repeat(64);
  assert.equal(await authenticated(secret, secret), true);
  for (const candidate of [undefined, '', {}, 'a'.repeat(63), 'b'.repeat(64), 'x'.repeat(257)]) {
    assert.equal(await authenticated(candidate, secret), false);
  }
  assert.equal(await authenticated('short', 'short'), false);
  assert.equal(await authenticated(secret, undefined), false);
});
