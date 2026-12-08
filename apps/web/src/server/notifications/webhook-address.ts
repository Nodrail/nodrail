import "server-only";
import { BlockList, isIP } from "node:net";

/**
 * Where a webhook may go. Only public addresses: never a private, shared,
 * link-local (cloud metadata lives there), multicast or reserved one, and
 * never loopback unless WEBHOOKS_ALLOW_LOCALHOST=true (development and
 * self-hosted setups that deliver to a receiver on the same host). The
 * check runs on the address each connection actually uses, so a name that
 * resolves elsewhere at send time (DNS rebinding) is refused there too.
 */

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  // Azure's WireServer and host endpoint: public space, but the host's own.
  ["168.63.129.16", 32],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const)
  blocked.addSubnet(network, prefix, "ipv6");

/**
 * IPv4-compatible (::a.b.c.d), IPv4-translated (SIIT) and IPv4-mapped
 * addresses unmapped doesn't read. Kept apart and checked for IPv6 only: a BlockList matches an IPv4
 * address against these ranges too, and would refuse every one.
 */
const embedded = new BlockList();
embedded.addSubnet("::", 96, "ipv6");
embedded.addSubnet("::ffff:0:0", 96, "ipv6");
// SIIT's IPv4-translated addresses (RFC 2765): ::ffff:0:a.b.c.d.
embedded.addSubnet("::ffff:0:0:0", 96, "ipv6");

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

export const localhostAllowed = () =>
  process.env.WEBHOOKS_ALLOW_LOCALHOST === "true";

/** `::ffff:10.0.0.1`, which a URL writes `::ffff:a00:1`, is 10.0.0.1. */
function unmapped(address: string) {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (dotted) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (!hex) return address;
  const [high, low] = [parseInt(hex[1]!, 16), parseInt(hex[2]!, 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/** An address literal, unmapped, and its family; null for a name. */
function literal(raw: string) {
  const address = unmapped(raw.replace(/^\[|\]$/g, ""));
  const family = isIP(address);
  return family
    ? { address, type: family === 4 ? ("ipv4" as const) : ("ipv6" as const) }
    : null;
}

/** Whether a delivery may connect to this address. */
export function addressAllowed(
  raw: string,
  allowLoopback = localhostAllowed(),
) {
  const ip = literal(raw);
  if (!ip) return false;
  if (loopback.check(ip.address, ip.type)) return allowLoopback;
  if (ip.type === "ipv6" && embedded.check(ip.address, "ipv6")) return false;
  return !blocked.check(ip.address, ip.type);
}

const isLoopbackName = (host: string) =>
  host === "localhost" || host.endsWith(".localhost");

/** Why this host can't be a webhook's, or null. */
function hostProblem(url: URL, allowLoopback: boolean) {
  const host = url.hostname.toLowerCase();
  const ip = literal(host);
  const loopbackHost = ip
    ? loopback.check(ip.address, ip.type)
    : isLoopbackName(host);
  if (url.protocol === "http:" && !(loopbackHost && allowLoopback))
    return "Use https://. Plain http:// is only for localhost where the deployment allows it.";
  if (loopbackHost && !allowLoopback)
    return "Webhooks go to public addresses, not localhost.";
  if (ip && !addressAllowed(host, allowLoopback))
    return "Webhooks go to public addresses, not private or reserved ones.";
  return null;
}

/**
 * Why a URL can't be a webhook's, or null: https only; http only to a
 * loopback host where allowed; an address literal only if public.
 */
export function urlProblem(text: string, allowLoopback = localhostAllowed()) {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "Give a full https:// URL.";
  }
  if (url.username || url.password || url.hash)
    return "Leave credentials and #fragments out of the URL.";
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return "Use https://.";
  return hostProblem(url, allowLoopback);
}
