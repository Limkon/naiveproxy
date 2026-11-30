import test from 'node:test';
import assert from 'node:assert/strict';
import { createPeer } from '../src/peer.mjs';
import { createProtocol, encode, DATA, FIN, ACK } from '../src/protocol.mjs';
import { MockSocket, tick } from './helpers.mjs';

function peer(ws, handlers = {}, limits) {
  return createPeer(ws, createProtocol(), { onData() {}, onFin() {}, ...handlers }, limits);
}
test('full duplex data with ACK backpressure and TCP half-close', async () => {
  const a = new MockSocket(), b = new MockSocket();
  a.other = b; b.other = a;
  const gotA = [], gotB = [];
  let finA = false, finB = false;
  const pa = peer(a, { onData: v => gotA.push(...v), onFin() { finA = true; } });
  const pb = peer(b, { onData: v => gotB.push(...v), onFin() { finB = true; } });
  try {
    await Promise.all([pa.send(new Uint8Array([1, 2])), pb.send(new Uint8Array([3, 4]))]);
    assert.deepEqual(gotA, [3, 4]); assert.deepEqual(gotB, [1, 2]);
    await pa.finish();
    assert.equal(finB, true); assert.equal(a.closed, false);
    await pb.send(new Uint8Array([5]));
    assert.deepEqual(gotA, [3, 4, 5]);
    await pb.finish(); await tick();
    assert.equal(finA, true); assert.equal(a.closed, true); assert.equal(b.closed, true);
  } finally { pa.close(); pb.close(); }
});

test('slow receiver delays ACK; second unacknowledged record is rejected', async () => {
  const ws = new MockSocket();
  let unblock;
  const p = peer(ws, { onData: () => new Promise(resolve => { unblock = resolve; }) });
  ws.message(encode(DATA, new Uint8Array([1])));
  await tick(); assert.equal(ws.sent.length, 0);
  ws.message(encode(DATA, new Uint8Array([2])));
  assert.equal(ws.closed, true); assert.equal(ws.code, 1008);
  unblock(); await tick(); p.close();
});

test('malformed records and unsolicited ACK close the tunnel', () => {
  for (const record of ['bad', encode(ACK), new Uint8Array([99, 0, 0, 0])]) {
    const ws = new MockSocket(); peer(ws); ws.message(record);
    assert.equal(ws.closed, true);
  }
});

test('send waits for ACK, concurrent send fails, close rejects pending send', async () => {
  const ws = new MockSocket(); const p = peer(ws);
  const first = p.send(new Uint8Array([1]));
  await assert.rejects(p.send(new Uint8Array([2])));
  p.close(); await assert.rejects(first);
});

test('byte limits and idle timeouts close and release resources', async () => {
  const ws = new MockSocket(); const p = peer(ws, {}, { byteLimit: 1 });
  await assert.rejects(p.send(new Uint8Array([1, 2]))); assert.ok(ws.closed);
  const incoming = new MockSocket(); peer(incoming, {}, { byteLimit: 1 });
  incoming.message(encode(DATA, new Uint8Array([1, 2]))); assert.ok(incoming.closed);
  const idle = new MockSocket(); peer(idle, {}, { idleMs: 5 });
  await new Promise(resolve => setTimeout(resolve, 20)); assert.ok(idle.closed);
});

test('no DATA is accepted after remote FIN', async () => {
  const ws = new MockSocket(); const p = peer(ws);
  ws.message(encode(FIN)); await tick();
  ws.message(encode(DATA, new Uint8Array([1])));
  assert.ok(ws.closed); p.close();
});
