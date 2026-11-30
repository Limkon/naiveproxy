import { connect } from 'cloudflare:sockets';
import { startTunnel } from './tunnel.mjs';

const HOME = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connection Lab</title><body><main><h1>Connection Lab</h1>
<p>A small, experimental connectivity project.</p></main></body></html>`;
const headers = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/tunnel' && request.method === 'GET' &&
        request.headers.get('upgrade')?.toLowerCase() === 'websocket' &&
        request.headers.get('origin') === url.origin &&
        typeof env.TUNNEL_TOKEN === 'string' && env.TUNNEL_TOKEN.length >= 32 &&
        env.TUNNEL_TOKEN.length <= 256) {
      const pair = new WebSocketPair();
      pair[1].accept();
      pair[1].binaryType = 'arraybuffer';
      startTunnel(pair[1], env, { connect });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    // This is only a normal web entry, not a claim of probe indistinguishability.
    const home = url.pathname === '/' && ['GET', 'HEAD'].includes(request.method);
    return new Response(request.method === 'HEAD' ? null : home ? HOME : 'Not found', {
      status: home ? 200 : 404, headers,
    });
  },
};
