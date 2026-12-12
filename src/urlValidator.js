const dns = require('node:dns').promises;
const net = require('node:net');

const MAX_URL_LENGTH = 2048;

class ValidationError extends Error {}

function isPrivateIPv4(ip) {
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||   // CGNAT
    (a === 169 && b === 254) ||             // link-local, cloud metadata (169.254.169.254)
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    a >= 224                                // multicast + reserved
  );
}

function isPrivateIPv6(ip) {
  const x = ip.toLowerCase();
  if (x === '::1' || x === '::') return true;
  if (/^f[cd]/.test(x)) return true;        // fc00::/7 unique local
  if (/^fe[89ab]/.test(x)) return true;     // fe80::/10 link-local
  if (x.startsWith('::ffff:')) {            // IPv4-mapped
    const v4 = x.slice(7);
    return net.isIPv4(v4) ? isPrivateIPv4(v4) : true; // hex form: block to be safe
  }
  return false;
}

function isPrivateIp(ip) {
  return net.isIPv4(ip) ? isPrivateIPv4(ip) : isPrivateIPv6(ip);
}

/**
 * Returns the normalized URL string, or throws ValidationError.
 * @param {string} raw
 * @param {{selfHost?: string}} opts  host of this shortener, to block self-loops
 */
async function validateTargetUrl(raw, { selfHost } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) throw new ValidationError('url is required');
  if (raw.length > MAX_URL_LENGTH) throw new ValidationError('url too long');

  let u;
  try { u = new URL(raw.trim()); } catch { throw new ValidationError('invalid url'); }

  // Allow-list, not block-list: javascript:, data:, file:, ftp: all fail here.
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ValidationError('only http and https urls are allowed');
  }
  if (u.username || u.password) throw new ValidationError('credentials in url not allowed');

  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase(); // strip IPv6 brackets
  if (!host) throw new ValidationError('invalid host');

  if (selfHost && host === selfHost.toLowerCase()) {
    throw new ValidationError('url points back to this service');
  }
  if (host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal')) {
    throw new ValidationError('private hosts not allowed');
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new ValidationError('private ip addresses not allowed');
  } else {
    let addrs;
    try { addrs = await dns.lookup(host, { all: true }); }
    catch { throw new ValidationError('host does not resolve'); }
    if (addrs.some((a) => isPrivateIp(a.address))) {
      throw new ValidationError('host resolves to a private ip');
    }
  }
  return u.toString();
}

module.exports = { validateTargetUrl, ValidationError, isPrivateIp };
