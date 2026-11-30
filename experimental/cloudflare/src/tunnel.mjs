import { createProtocol, CHUNK } from './protocol.mjs';
import { createPeer } from './peer.mjs';
import { authenticated, targetAllowed, resolvePublic } from './policy.mjs';

// connect is injected so Node tests never need the cloudflare:sockets module.
export function startTunnel(ws, env, { connect, resolve = resolvePublic }) {
  let socket, reader, writer, peer;
  let state = 'hello';
  let ended = false;
  const timeout = setTimeout(() => cleanup(), 10_000);
  function cleanup() {
    if (ended) return;
    ended = true;
    state = 'closed';
    clearTimeout(timeout);
    peer?.close();
    if (reader) reader.cancel().catch(() => {});
    if (writer) writer.abort().catch(() => {});
    try { if (socket) Promise.resolve(socket.close()).catch(() => {}); } catch { /* Closed. */ }
    try { ws.close(1000, 'Session ended'); } catch { /* Already closed. */ }
  }
  ws.addEventListener('close', cleanup);
  ws.addEventListener('error', cleanup);
  async function hello(event) {
    if (state !== 'hello') { cleanup(); return; }
    state = 'opening';
    try {
      if (typeof event.data !== 'string' || event.data.length > 2048) throw new Error('Bad hello');
      const message = JSON.parse(event.data);
      if (message?.version !== 1 || !await authenticated(message.token, env.TUNNEL_TOKEN) ||
          !targetAllowed(message.host, message.port, env)) throw new Error('Not permitted');
      if (ended) return;
      const address = await resolve(message.host.toLowerCase());
      if (ended) return;
      socket = connect({ hostname: address, port: message.port }, { allowHalfOpen: true });
      // Attach both rejection handlers immediately; Workers sockets expose closed.
      socket.closed?.catch(cleanup);
      await socket.opened;
      if (ended) { await socket.close(); return; }
      reader = socket.readable.getReader();
      writer = socket.writable.getWriter();
      ws.removeEventListener('message', hello);
      clearTimeout(timeout);
      state = 'ready';
      peer = createPeer(ws, createProtocol(), {
        onData: payload => writer.write(payload),
        onFin: () => writer.close(),
        onClose: cleanup,
      });
      ws.send(JSON.stringify({ version: 1, ready: true }));
      // Starts synchronously; rejection is always consumed, including ACK waits.
      pump().catch(cleanup);
    } catch {
      cleanup(); // No token, target, or resolver errors sent to clients or logs.
    }
  }
  async function pump() {
    while (!ended) {
      const { value, done } = await reader.read();
      if (done) { await peer.finish(); return; }
      for (let offset = 0; offset < value.length; offset += CHUNK) {
        await peer.send(value.subarray(offset, offset + CHUNK));
      }
    }
  }
  ws.addEventListener('message', hello);
  return cleanup;
}
