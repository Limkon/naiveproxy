import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { hostname } from '../src/policy.mjs';
import { CHUNK } from '../src/protocol.mjs';

const REPLY = code => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);

// One iterator owns all incoming data, including pipelined handshake/data.
export async function negotiate(iterator, socket) {
  let buffered = Buffer.alloc(0);
  async function take(n) {
    while (buffered.length < n) {
      const { value, done } = await iterator.next();
      if (done) throw new Error('Truncated SOCKS request');
      buffered = Buffer.concat([buffered, value]);
      if (buffered.length > 128 * 1024) throw new Error('SOCKS buffer limit');
    }
    const result = buffered.subarray(0, n);
    buffered = buffered.subarray(n);
    return result;
  }
  const greeting = await take(2);
  if (greeting[0] !== 5 || greeting[1] === 0) throw new Error('Unsupported SOCKS version');
  function replied(message, bytes) {
    socket.write(bytes);
    return Object.assign(new Error(message), { replySent: true });
  }
  const methods = await take(greeting[1]);
  if (!methods.includes(0)) throw replied('No auth method', Buffer.from([5, 255]));
  socket.write(Buffer.from([5, 0]));
  const header = await take(4);
  if (header[0] !== 5 || header[2] !== 0) throw new Error('Invalid SOCKS header');
  if (header[1] !== 1) throw replied('CONNECT only', REPLY(7));
  if (header[3] !== 3) throw replied('Use remote DNS', REPLY(8));
  const length = (await take(1))[0];
  if (!length) throw new Error('Empty hostname');
  const raw = await take(length);
  if ([...raw].some(byte => byte > 127)) throw new Error('Use punycode hostname');
  const host = hostname(raw.toString('ascii'));
  const port = (await take(2)).readUInt16BE();
  if (!host || !port) throw new Error('Invalid target');
  return { host, port, remaining: buffered };
}

export function writeSocket(socket, payload) {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) { reject(new Error('Socket closed')); return; }
    socket.write(payload, error => error ? reject(error) : resolve());
  });
}

export function createSocksServer(bridge, { maxConnections = 32 } = {}) {
  const connections = new Map();
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    if (connections.size >= maxConnections) { socket.destroy(); return; }
    const id = randomUUID();
    let release;
    const connected = new Promise(resolve => { release = resolve; });
    connections.set(id, { socket, connected });
    let ready = false;
    const handshakeTimeout = setTimeout(() => socket.destroy(), 15_000);
    const closeRemote = () => Promise.resolve(bridge.close(id)).catch(() => {});
    socket.on('error', () => {});
    socket.on('close', hadError => {
      release();
      connections.delete(id);
      clearTimeout(handshakeTimeout);
      if (hadError || !socket.readableEnded || !socket.writableFinished) closeRemote();
    });
    (async () => {
      const iterator = socket.iterator({ destroyOnReturn: false });
      try {
        const { host, port, remaining } = await negotiate(iterator, socket);
        await bridge.open({ id, host, port });
        if (socket.destroyed) throw new Error('Local connection closed');
        ready = true;
        clearTimeout(handshakeTimeout);
        await writeSocket(socket, REPLY(0));
        release();
        async function send(bytes) {
          for (let i = 0; i < bytes.length; i += CHUNK) {
            await bridge.send(id, bytes.subarray(i, i + CHUNK).toString('base64'));
          }
        }
        await send(remaining);
        while (true) {
          const { done, value } = await iterator.next();
          if (done) break;
          await send(value);
        }
        await bridge.finish(id);
      } catch (error) {
        if (!ready && !socket.destroyed) {
          socket.end(error.replySent ? undefined : REPLY(1));
          const timer = setTimeout(() => socket.destroy(), 1000);
          timer.unref();
        } else socket.destroy();
        await closeRemote();
      } finally {
        clearTimeout(handshakeTimeout);
        await iterator.return();
      }
    })().catch(() => socket.destroy());
  });
  async function deliver(id, type, data) {
    const connection = connections.get(id);
    if (!connection) throw new Error('Local connection closed');
    const { socket, connected } = connection;
    if (type !== 'close') await connected;
    if (socket.destroyed) throw new Error('Local connection closed');
    if (type === 'data') return writeSocket(socket, Buffer.from(data, 'base64'));
    if (type === 'fin') {
      if (socket.destroyed) throw new Error('Local connection closed');
      socket.end();
      if (!socket.writableFinished) await once(socket, 'finish');
      return;
    }
    if (type === 'close') {
      if (!(socket.readableEnded && socket.writableFinished)) socket.destroy();
      return;
    }
    throw new Error('Invalid delivery type');
  }
  return { server, deliver, destroy() {
    for (const { socket } of connections.values()) socket.destroy();
    server.close();
  } };
}
