// Injected into an isolated Chrome page. The external WebSocket uses Chrome's
// network stack, NOT Node's TLS implementation. One WebSocket per TCP stream.
export function installBridge(createProtocol, createPeer) {
  const codec = createProtocol();
  const sessions = new Map();
  const base64 = bytes => {
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text);
  };
  const unbase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
  globalThis.tunnelBridge = {
    async open({ id, token, host, port }) {
      if (sessions.has(id) || sessions.size >= 32) throw new Error('Connection limit');
      const url = new URL('/tunnel', location.origin);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      let peer;
      const session = { ws, peer: null };
      sessions.set(id, session);
      try {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => fail(), 12_000);
          function fail() { clearTimeout(timeout); reject(new Error('Tunnel unavailable')); }
          ws.addEventListener('error', fail, { once: true });
          ws.addEventListener('close', fail, { once: true });
          ws.addEventListener('open', () => {
            ws.send(JSON.stringify({ version: 1, token, host, port }));
          }, { once: true });
          ws.addEventListener('message', event => {
            try {
              const message = JSON.parse(event.data);
              if (message.version !== 1 || message.ready !== true) throw new Error();
              peer = createPeer(ws, codec, {
                onData: payload => globalThis.deliverTunnel(id, 'data', base64(payload)),
                onFin: () => globalThis.deliverTunnel(id, 'fin', ''),
                onClose: () => {
                  sessions.delete(id);
                  globalThis.deliverTunnel(id, 'close', '').catch(() => {});
                },
              });
              session.peer = peer;
              clearTimeout(timeout);
              ws.removeEventListener('error', fail);
              ws.removeEventListener('close', fail);
              resolve();
            } catch { fail(); }
          }, { once: true });
        });
      } catch (error) {
        sessions.delete(id);
        peer?.close();
        ws.close();
        throw error;
      }
    },
    async send(id, data) {
      const peer = sessions.get(id)?.peer;
      if (!peer) throw new Error('Tunnel closed');
      await peer.send(unbase64(data));
    },
    async finish(id) {
      const peer = sessions.get(id)?.peer;
      if (!peer) throw new Error('Tunnel closed');
      await peer.finish();
    },
    close(id) {
      const session = sessions.get(id);
      if (!session) return;
      sessions.delete(id);
      if (session.peer) session.peer.close();
      else session.ws.close();
    },
  };
}
