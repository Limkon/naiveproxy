import test from 'node:test';
import assert from 'node:assert/strict';
import { negotiate, createSocksServer } from '../client/socks.mjs';
import net from 'node:net';
import { once } from 'node:events';

function iterator(chunks) { return (async function* () { yield* chunks; })(); }
const host = Buffer.from('example.com');
const request = Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([1, 187])]);

test('fragmented SOCKS greeting and request, including pipelined data', async () => {
  const bytes = Buffer.concat([Buffer.from([5, 1, 0]), request, Buffer.from('early')]);
  for (const chunks of [[bytes], [...bytes].map(byte => Buffer.from([byte]))]) {
    const it = iterator(chunks), writes = [];
    const result = await negotiate(it, { write: bytes => writes.push(bytes) });
    assert.equal(result.host, 'example.com'); assert.equal(result.port, 443);
    const tail = [result.remaining];
    for await (const rest of it) tail.push(rest);
    assert.equal(Buffer.concat(tail).toString(), 'early');
    assert.deepEqual(writes, [Buffer.from([5, 0])]);
  }
});

test('SOCKS rejects missing auth, UDP, IP targets and truncated inputs', async () => {
  const udp = Buffer.from(request); udp[1] = 3;
  const ip = Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0, 80]);
  for (const bytes of [Buffer.from([5, 1, 2]), Buffer.from([4, 1, 0]),
    Buffer.concat([Buffer.from([5, 1, 0]), udp]), Buffer.concat([Buffer.from([5, 1, 0]), ip]),
    Buffer.from([5, 1, 0, 5])]) {
    await assert.rejects(negotiate(iterator([bytes]), { write() {} }));
  }
});

test('TCP SOCKS server does not duplicate an already-sent error reply', async t => {
  const socks = createSocksServer({ close() {} });
  socks.server.listen(0, '127.0.0.1'); await once(socks.server, 'listening');
  t.after(() => socks.destroy());
  const client = net.createConnection({ host: '127.0.0.1', port: socks.server.address().port });
  t.after(() => client.destroy());
  client.end(Buffer.from([5, 1, 2]));
  const chunks = [];
  for await (const chunk of client) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from([5, 255]));
});

test('server banner cannot overtake the SOCKS success reply', async t => {
  let delivery;
  const socks = createSocksServer({
    open({ id }) {
      // Simulate an eager target sending before browser.open has returned.
      delivery = socks.deliver(id, 'data', Buffer.from('banner').toString('base64'));
    },
    send() {}, finish() {}, close() {},
  });
  socks.server.listen(0, '127.0.0.1'); await once(socks.server, 'listening');
  t.after(() => socks.destroy());
  const client = net.createConnection({ host: '127.0.0.1', port: socks.server.address().port });
  t.after(() => client.destroy());
  client.write(Buffer.concat([Buffer.from([5, 1, 0]), request]));
  const chunks = [];
  let size = 0;
  for await (const chunk of client) {
    chunks.push(chunk); size += chunk.length;
    if (size >= 18) break;
  }
  await delivery;
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([
    Buffer.from([5, 0, 5, 0, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from('banner'),
  ]));
});
