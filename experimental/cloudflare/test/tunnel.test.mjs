import test from 'node:test';
import assert from 'node:assert/strict';
import { startTunnel } from '../src/tunnel.mjs';
import { createPeer } from '../src/peer.mjs';
import { createProtocol } from '../src/protocol.mjs';
import { MockSocket, tick } from './helpers.mjs';

const token = 'secret'.repeat(8);
const env = { TUNNEL_TOKEN: token, ALLOWED_HOSTS: 'example.com', ALLOWED_PORTS: '443' };
const hello = changes => JSON.stringify({ version: 1, token, host: 'example.com', port: 443, ...changes });
const waitFor = async predicate => {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate(), 'Expected async condition');
};

test('authentication, version and allowlist failures never dial or resolve', async () => {
  for (const message of ['not json', new Uint8Array([1]), hello({ token: 'bad' }),
    hello({ version: 2 }), hello({ host: 'evil.test' }), hello({ port: 22 })]) {
    const ws = new MockSocket();
    let dialed = false;
    const cleanup = startTunnel(ws, env, {
      connect() { dialed = true; throw new Error(); },
      resolve() { dialed = true; throw new Error(); },
    });
    try {
      ws.message(message);
      await waitFor(() => ws.closed);
      assert.equal(dialed, false); assert.equal(ws.sent.length, 0);
    } finally { cleanup(); }
  }
});

test('early messages during authentication close the session', async () => {
  const ws = new MockSocket();
  const cleanup = startTunnel(ws, env, { connect() { throw new Error('Must not dial'); } });
  ws.message(hello()); ws.message(hello());
  await tick(); assert.ok(ws.closed); cleanup();
});

test('tunnel pins resolved address, relays bytes and propagates both FINs', async () => {
  const ws = new MockSocket(), client = new MockSocket();
  ws.other = client; client.other = ws;
  const writes = [], reads = [];
  let remoteRead, writeEnded = false, closeCount = 0;
  const stream = new ReadableStream({ start(controller) { remoteRead = controller; } });
  let ready;
  const readyPromise = new Promise(resolve => { ready = resolve; });
  let cp;
  client.addEventListener('message', function init(event) {
    if (typeof event.data !== 'string') return;
    assert.equal(JSON.parse(event.data).ready, true);
    client.removeEventListener('message', init);
    cp = createPeer(client, createProtocol(), {
      onData: payload => reads.push(...payload), onFin() {}, onClose() {},
    });
    ready();
  });
  const cleanup = startTunnel(ws, env, {
    resolve: async host => { assert.equal(host, 'example.com'); return '1.1.1.1'; },
    connect(address, options) {
      assert.deepEqual(address, { hostname: '1.1.1.1', port: 443 });
      assert.equal(options.allowHalfOpen, true);
      return { opened: Promise.resolve(), readable: stream,
        writable: new WritableStream({ write: bytes => writes.push(...bytes), close() { writeEnded = true; } }),
        close() { closeCount++; },
      };
    },
  });
  try {
    client.send(hello()); await readyPromise;
    await cp.send(new Uint8Array([1, 2, 3])); assert.deepEqual(writes, [1, 2, 3]);
    await cp.finish(); assert.ok(writeEnded); assert.equal(ws.closed, false);
    remoteRead.enqueue(new Uint8Array([4, 5, 6])); remoteRead.close();
    await waitFor(() => ws.closed);
    assert.deepEqual(reads, [4, 5, 6]); assert.equal(closeCount, 1);
  } finally { cp?.close(); cleanup(); }
});

test('dial failures close without exposing details', async () => {
  const ws = new MockSocket();
  const cleanup = startTunnel(ws, env, {
    resolve: async () => '1.1.1.1', connect() { throw new Error('sensitive internal error'); },
  });
  try { ws.message(hello()); await waitFor(() => ws.closed); assert.deepEqual(ws.sent, []); }
  finally { cleanup(); }
});
