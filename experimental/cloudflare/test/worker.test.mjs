import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Exercise the real Workers runtime, including cloudflare:sockets import and 101.
test('Worker routing, Origin validation and invalid authentication in workerd', { timeout: 30_000 }, async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: new URL('../src/', import.meta.url).pathname,
    modules: ['worker', 'tunnel', 'peer', 'protocol', 'policy'].map(name => ({
      type: 'ESModule', path: new URL(`../src/${name}.mjs`, import.meta.url).pathname,
    })),
    compatibilityDate: '2026-01-01',
    bindings: { TUNNEL_TOKEN: 'a'.repeat(64), ALLOWED_HOSTS: '', ALLOWED_PORTS: '443' },
    telemetry: { enabled: false },
  }));
  t.after(() => mf.dispose());
  const home = await mf.dispatchFetch('https://lab.example/');
  assert.equal(home.status, 200); assert.match(await home.text(), /Connection Lab/);
  const head = await mf.dispatchFetch('https://lab.example/', { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  const missing = await mf.dispatchFetch('https://lab.example/tunnel');
  assert.equal(missing.status, 404);
  for (const origin of [null, 'https://evil.example', 'null']) {
    const headers = { Upgrade: 'websocket' };
    if (origin) headers.Origin = origin;
    assert.equal((await mf.dispatchFetch('https://lab.example/tunnel', { headers })).status, 404);
  }
  const upgraded = await mf.dispatchFetch('https://lab.example/tunnel', {
    headers: { Upgrade: 'websocket', Origin: 'https://lab.example' },
  });
  assert.equal(upgraded.status, 101);
  const ws = upgraded.webSocket;
  ws.accept();
  const closed = new Promise(resolve => ws.addEventListener('close', resolve));
  ws.send(JSON.stringify({ version: 1, token: 'wrong', host: 'example.com', port: 443 }));
  await closed;
});
