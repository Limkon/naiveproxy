import test from 'node:test';
import assert from 'node:assert/strict';
import { DATA, FIN, ACK, CHUNK, MAX_FRAME, encode, decode } from '../src/protocol.mjs';

test('binary records round-trip, including maximum payload and random padding', () => {
  for (const size of [1, 255, 4096, CHUNK]) {
    const payload = crypto.getRandomValues(new Uint8Array(size));
    for (const padded of [false, true]) {
      const record = encode(DATA, payload, padded);
      assert.ok(record.length <= MAX_FRAME);
      assert.deepEqual(decode(record.buffer), { type: DATA, payload });
    }
  }
  for (const type of [FIN, ACK]) assert.equal(decode(encode(type)).type, type);
});

test('malformed, text, empty and oversized records fail closed', () => {
  for (const record of ['text', new ArrayBuffer(0), new Uint8Array(MAX_FRAME + 1),
    new Uint8Array([3, 0, 0, 0]), new Uint8Array([DATA, 0, 0, 0]),
    new Uint8Array([FIN, 0, 0, 1, 0]), new Uint8Array([DATA, 0, 1, 0])]) {
    assert.throws(() => decode(record));
  }
  assert.throws(() => encode(DATA));
  assert.throws(() => encode(DATA, new Uint8Array(CHUNK + 1)));
  assert.throws(() => encode(FIN, new Uint8Array(1)));
});
