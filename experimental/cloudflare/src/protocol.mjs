// Shared by Worker, browser and tests. Kept self-contained for browser injection.
export function createProtocol() {
  // Experimental protocol, NOT the NaiveProxy wire protocol.
  const DATA = 0;
  const FIN = 1;
  const ACK = 2;
  const CHUNK = 16 * 1024;
  const PAD_RECORDS = 8;
  const MAX_FRAME = CHUNK + 4 + 255;

  // A complete record occupies exactly one binary WebSocket message:
  // type(1), payload length(2, big endian), padding length(1), payload, padding.
  function encode(type, payload = new Uint8Array(), padded = false) {
    if (!(payload instanceof Uint8Array) || payload.length > CHUNK ||
        ![DATA, FIN, ACK].includes(type) || (type !== DATA && payload.length) ||
        (type === DATA && !payload.length)) {
      throw new Error('Invalid record');
    }
    const n = padded && type === DATA ? crypto.getRandomValues(new Uint8Array(1))[0] : 0;
    const frame = new Uint8Array(4 + payload.length + n);
    frame[0] = type;
    frame[1] = payload.length >> 8;
    frame[2] = payload.length & 255;
    frame[3] = n;
    frame.set(payload, 4);
    if (n) crypto.getRandomValues(frame.subarray(4 + payload.length));
    return frame;
  }

  function decode(buffer) {
    const frame = buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : buffer;
    if (!(frame instanceof Uint8Array) || frame.length < 4 || frame.length > MAX_FRAME) {
      throw new Error('Invalid record size');
    }
    const type = frame[0];
    const size = (frame[1] << 8) | frame[2];
    if (![DATA, FIN, ACK].includes(type) || size > CHUNK ||
        frame.length !== 4 + size + frame[3] ||
        (type !== DATA && (size || frame[3])) || (type === DATA && !size)) {
      throw new Error('Invalid record');
    }
    return { type, payload: frame.subarray(4, 4 + size) };
  }

  return { DATA, FIN, ACK, CHUNK, PAD_RECORDS, MAX_FRAME, encode, decode };
}
export const { DATA, FIN, ACK, CHUNK, PAD_RECORDS, MAX_FRAME, encode, decode } = createProtocol();
