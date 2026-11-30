import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright-core';
import { createProtocol } from '../src/protocol.mjs';
import { createPeer } from '../src/peer.mjs';
import { startTunnel } from '../src/tunnel.mjs';
import { installBridge } from '../client/bridge.mjs';
import { createSocksServer } from '../client/socks.mjs';

test('real Chromium: SOCKS → WebSocket → tunnel → TCP, pipelining and half-close', {
  skip: !process.env.CHROME_PATH && 'Set CHROME_PATH to run the real-browser test', timeout: 30_000,
}, async t => {
  const token = 'test-only-secret-'.repeat(4);
  const echo = net.createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => {});
    socket.write('banner:');
    socket.on('data', data => socket.write(data));
    socket.on('end', () => socket.end(':after-fin'));
  });
  echo.listen(0, '127.0.0.1'); await once(echo, 'listening');
  t.after(() => echo.close());
  const web = http.createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><title>Test</title>');
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024, perMessageDeflate: false });
  web.on('upgrade', (request, socket, head) => {
    if (request.url !== '/tunnel' || request.headers.origin !== `http://127.0.0.1:${web.address().port}`) {
      socket.destroy(); return;
    }
    wss.handleUpgrade(request, socket, head, ws => {
      ws.binaryType = 'arraybuffer';
      startTunnel(ws, { TUNNEL_TOKEN: token, ALLOWED_HOSTS: 'echo.example', ALLOWED_PORTS: '443' }, {
        resolve: async () => '1.1.1.1', // Local fixture only; production uses public DNS pinning.
        connect(address) {
          assert.deepEqual(address, { hostname: '1.1.1.1', port: 443 });
          const tcp = net.createConnection({ host: '127.0.0.1', port: echo.address().port, allowHalfOpen: true });
          tcp.on('error', () => {});
          return {
            opened: once(tcp, 'connect'),
            readable: Readable.toWeb(tcp), writable: Writable.toWeb(tcp),
            close: () => tcp.destroy(),
          };
        },
      });
    });
  });
  web.listen(0, '127.0.0.1'); await once(web, 'listening');
  t.after(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); web.close(); });
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH,
    chromiumSandbox: process.env.CHROME_NO_SANDBOX !== '1',
    headless: true,
    ...(process.env.CHROME_SINGLE_PROCESS === '1' ? { args: ['--single-process', '--no-zygote'] } : {}),
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const origin = `http://127.0.0.1:${web.address().port}`;
  await context.route('**/*', route => {
    return new URL(route.request().url()).origin === origin ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  await page.goto(origin);
  let socks;
  await page.exposeBinding('deliverTunnel', (_, ...args) => socks.deliver(...args));
  await page.evaluate(`(${installBridge.toString()})(${createProtocol.toString()}, ${createPeer.toString()})`);
  const call = (method, args) => page.evaluate(({ method, args }) => tunnelBridge[method](...args), { method, args });
  socks = createSocksServer({
    open: options => call('open', [{ ...options, token }]),
    send: (...args) => call('send', args), finish: (...args) => call('finish', args),
    close: (...args) => call('close', args),
  });
  socks.server.listen(0, '127.0.0.1'); await once(socks.server, 'listening');
  t.after(() => socks.destroy());
  const payload = randomBytes(256 * 1024 + 71);
  const host = Buffer.from('echo.example');
  const request = Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([1, 187])]);
  const client = net.createConnection({ host: '127.0.0.1', port: socks.server.address().port, allowHalfOpen: true });
  t.after(() => client.destroy());
  client.end(Buffer.concat([Buffer.from([5, 1, 0]), request, payload]));
  const chunks = [];
  for await (const chunk of client) chunks.push(chunk);
  const output = Buffer.concat(chunks);
  assert.deepEqual(output.subarray(0, 12), Buffer.from([5, 0, 5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
  assert.deepEqual(output.subarray(12), Buffer.concat([Buffer.from('banner:'), payload, Buffer.from(':after-fin')]));
});
