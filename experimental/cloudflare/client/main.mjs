import { chromium } from 'playwright-core';
import { createProtocol } from '../src/protocol.mjs';
import { createPeer } from '../src/peer.mjs';
import { installBridge } from './bridge.mjs';
import { createSocksServer } from './socks.mjs';

async function main() {
  const token = process.env.TUNNEL_TOKEN;
  const origin = new URL(process.env.WORKER_ORIGIN || '');
  if (origin.protocol !== 'https:' || origin.username || origin.password ||
      origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('WORKER_ORIGIN must be an HTTPS origin without a path or credentials');
  }
  if (!token || token.length < 32 || token.length > 256) throw new Error('TUNNEL_TOKEN must be 32–256 characters');
  const port = Number(process.env.SOCKS_PORT || '1080');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SOCKS_PORT');
  const browser = await chromium.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
    headless: true,
    chromiumSandbox: process.env.CHROME_NO_SANDBOX !== '1',
  });
  let socks;
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === origin.origin ? route.continue() : route.abort();
    });
    const response = await page.goto(origin.origin, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    if (!response?.ok() || new URL(page.url()).origin !== origin.origin) throw new Error('Worker homepage unavailable');
    await page.exposeBinding('deliverTunnel', (source, ...args) => {
      if (source.frame !== page.mainFrame()) throw new Error('Unexpected frame');
      return socks.deliver(...args);
    });
    await page.evaluate(`(${installBridge.toString()})(${createProtocol.toString()}, ${createPeer.toString()})`);
    const call = (method, args) => page.evaluate(({ method, args }) => globalThis.tunnelBridge[method](...args), { method, args });
    socks = createSocksServer({
      open: options => call('open', [{ ...options, token }]),
      send: (...args) => call('send', args),
      finish: (...args) => call('finish', args),
      close: (...args) => call('close', args),
    });
    await new Promise((resolve, reject) => {
      socks.server.once('error', reject);
      // This local SOCKS port has no authentication: never expose it to the LAN.
      socks.server.listen(port, '127.0.0.1', resolve);
    });
    const stop = () => { socks.destroy(); browser.close().catch(() => {}); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    browser.once('disconnected', () => socks.destroy());
    page.once('close', stop);
    page.once('crash', stop);
    socks.server.on('error', stop);
    console.log(`Experimental SOCKS5 listening on 127.0.0.1:${port}; use socks5h for remote DNS.`);
  } catch (error) {
    socks?.destroy();
    await browser.close();
    throw error;
  }
}
main().catch(() => {
  console.error('Client startup failed. Check Chrome, WORKER_ORIGIN, token and local port (see README).');
  process.exitCode = 1;
});
