// Stop-and-wait in each direction bounds application buffering to one record.
// Deliberately conservative prototype: one ACK per record reduces throughput.
// No imports: this same function also runs inside Chrome via Playwright.
export function createPeer(ws, codec, { onData, onFin, onClose }, limits = {}) {
  const { DATA, FIN, ACK, CHUNK, PAD_RECORDS, encode, decode } = codec;
  const byteLimit = limits.byteLimit ?? 64 * 1024 * 1024;
  const idleMs = limits.idleMs ?? 60_000;
  const lifetimeMs = limits.lifetimeMs ?? 300_000;
  let closed = false, writing = false, localFin = false, remoteFin = false;
  let pending = null, sentRecords = 0, sentBytes = 0, receivedBytes = 0;
  let idle;
  const lifetime = setTimeout(() => close(), lifetimeMs);
  function touch() {
    clearTimeout(idle);
    idle = setTimeout(() => close(), idleMs);
  }
  function close(code = 1000) {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    clearTimeout(lifetime);
    ws.removeEventListener('message', receive);
    if (pending) {
      pending.reject(new Error('Tunnel closed'));
      pending = null;
    }
    try { ws.close(code, 'Session ended'); } catch { /* Already closed. */ }
    try { onClose?.(); } catch { /* Cleanup must not throw. */ }
  }
  function maybeDone() { if (localFin && remoteFin) close(); }
  function sendRecord(type, payload) {
    if (closed || localFin || pending) return Promise.reject(new Error('Tunnel not writable'));
    touch();
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
      try {
        ws.send(encode(type, payload, type === DATA && sentRecords++ < PAD_RECORDS));
      } catch {
        close(1011);
      }
    });
  }
  async function receive(event) {
    if (closed) return;
    try {
      const { type, payload } = decode(event.data);
      touch();
      if (type === ACK) {
        if (!pending) throw new Error('Unexpected ACK');
        const saved = pending;
        pending = null;
        saved.resolve();
        return;
      }
      if (writing || remoteFin) throw new Error('Peer exceeded receive window');
      writing = true;
      if (type === DATA) {
        receivedBytes += payload.length;
        if (receivedBytes > byteLimit) throw new Error('Byte limit exceeded');
        await onData(payload);
      } else {
        await onFin();
        remoteFin = true;
      }
      if (closed) return;
      writing = false;
      ws.send(encode(ACK));
      maybeDone();
    } catch {
      close(1008);
    }
  }
  ws.addEventListener('message', receive);
  ws.addEventListener('close', () => close());
  ws.addEventListener('error', () => close(1011));
  touch();
  return {
    async send(payload) {
      if (!(payload instanceof Uint8Array) || !payload.length || payload.length > CHUNK) {
        throw new Error('Invalid payload');
      }
      sentBytes += payload.length;
      if (sentBytes > byteLimit) { close(1008); throw new Error('Byte limit exceeded'); }
      await sendRecord(DATA, payload);
    },
    async finish() {
      await sendRecord(FIN);
      localFin = true;
      maybeDone();
    },
    close,
  };
}
