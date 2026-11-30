export function hostname(value) {
  if (typeof value !== 'string' || value.length > 253 || value !== value.trim()) return null;
  const host = value.toLowerCase();
  if (!host.includes('.') || /^\d+[.\d]*$/.test(host) ||
      !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return host;
}

export function targetAllowed(host, port, env) {
  const normalized = hostname(host);
  const hosts = String(env.ALLOWED_HOSTS || '').split(',').map(v => hostname(v.trim())).filter(Boolean);
  const ports = String(env.ALLOWED_PORTS || '443').split(',').map(v => Number(v.trim()));
  return normalized !== null && Number.isInteger(port) && port > 0 && port <= 65535 &&
    ports.includes(port) && hosts.includes(normalized);
}

// Conservative IPv4-only egress. Refuse special-use ranges and pin the checked
// address when connecting; do not resolve the hostname a second time in connect().
export function publicIPv4(address) {
  if (typeof address !== 'string') return false;
  const pieces = address.split('.');
  if (pieces.length !== 4 || pieces.some(v => !/^(0|[1-9]\d{0,2})$/.test(v) || +v > 255)) return false;
  const [a, b, c] = pieces.map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}

export async function resolvePublic(host, fetcher = fetch) {
  if (!hostname(host)) throw new Error('Invalid hostname');
  const url = new URL('https://cloudflare-dns.com/dns-query');
  url.searchParams.set('name', host);
  url.searchParams.set('type', 'A');
  const response = await fetcher(url, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('DNS failure');
  const answer = await response.json();
  const addresses = (answer.Answer || []).filter(r => r.type === 1).map(r => r.data);
  if (answer.Status !== 0 || !addresses.length || addresses.some(ip => !publicIPv4(ip))) {
    throw new Error('No permitted address');
  }
  return addresses[0];
}

export async function authenticated(supplied, expected) {
  if (typeof expected !== 'string' || expected.length < 32 || expected.length > 256 ||
      typeof supplied !== 'string' || supplied.length > 256) return false;
  // Fixed-size digest comparison without a content-dependent early exit.
  // JS does not provide a general constant-time execution guarantee.
  const digest = s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  const [a, b] = await Promise.all([digest(supplied), digest(expected)]);
  const av = new Uint8Array(a), bv = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < av.length; i++) difference |= av[i] ^ bv[i];
  return difference === 0;
}
