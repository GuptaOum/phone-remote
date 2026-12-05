/**
 * Which addresses the server may fetch from, and which links it may send a
 * browser to. Both inputs come from outside, so anything unrecognised is
 * refused.
 */
const net = require('net');

const v4Private = new net.BlockList();
for (const [base, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) v4Private.addSubnet(base, bits, 'ipv4');

// IPv6 is the other way round: only ordinary public (global unicast) space is
// allowed. That refuses loopback, link-local, unique-local and every form that
// wraps an IPv4 address (::ffff:127.0.0.1, 64:ff9b::…, 6to4, Teredo).
const v6Public = new net.BlockList();
v6Public.addSubnet('2000::', 3, 'ipv6');
const v6Tunnels = new net.BlockList();
v6Tunnels.addSubnet('2001::', 32, 'ipv6');
v6Tunnels.addSubnet('2002::', 16, 'ipv6');

/** `host` is an IP address, with or without the [] a URL puts around IPv6. */
function isBlockedIp(host) {
  const ip = String(host).replace(/^\[|\]$/g, '');
  if (net.isIPv4(ip)) return v4Private.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return !v6Public.check(ip, 'ipv6') || v6Tunnels.check(ip, 'ipv6');
  return true;
}

/** True when a URL's host is written as an address the server must not fetch. */
function isBlockedLiteralHost(hostname) {
  return net.isIP(hostname.replace(/^\[|\]$/g, '')) !== 0 && isBlockedIp(hostname);
}

// Schemes that run or display content in the page that follows them. Apps such
// as editors register their own schemes (cursor://…), so those stay allowed.
const UNSAFE_REDIRECT_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:']);

function isSafeRedirectUri(uri) {
  try { return !UNSAFE_REDIRECT_SCHEMES.has(new URL(uri).protocol); }
  catch { return false; }
}

module.exports = { isBlockedIp, isBlockedLiteralHost, isSafeRedirectUri };
