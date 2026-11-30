import { EventEmitter } from 'node:events';

export class MockSocket extends EventEmitter {
  constructor() { super(); this.sent = []; this.closed = false; }
  addEventListener(name, fn) { this.on(name, fn); }
  removeEventListener(name, fn) { this.off(name, fn); }
  send(data) {
    if (this.closed) throw new Error('Closed');
    this.sent.push(data);
    if (this.other) queueMicrotask(() => {
      this.other.emit('message', { data });
    });
  }
  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    this.code = code;
    queueMicrotask(() => this.emit('close', {}));
    if (this.other && !this.other.closed) this.other.close(code);
  }
  message(data) { this.emit('message', { data }); }
}
export const tick = () => new Promise(resolve => setImmediate(resolve));
