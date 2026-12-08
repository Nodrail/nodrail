import { describe, expect, test } from "vitest";
import {
  addressAllowed,
  urlProblem,
} from "@/server/notifications/webhook-address";

// Where a webhook may connect: each address a name resolves to is checked
// with addressAllowed; a URL's own host with urlProblem.
describe("addressAllowed", () => {
  test.each([
    // Private, shared and special IPv4.
    ["10.0.0.5", false],
    ["172.16.3.4", false],
    ["192.168.1.1", false],
    ["100.64.0.1", false],
    ["100.127.255.254", false],
    ["0.0.0.0", false],
    ["0.1.2.3", false],
    ["255.255.255.255", false],
    ["224.0.0.1", false],
    // Cloud metadata: AWS, GCP and Azure IMDS, Alibaba, Oracle, AWS IPv6,
    // and Azure's WireServer.
    ["169.254.169.254", false],
    ["100.100.100.200", false],
    ["192.0.0.192", false],
    ["fd00:ec2::254", false],
    ["168.63.129.16", false],
    // Not dotted-decimal: a name, never a literal to connect to.
    ["2130706433", false],
    ["0177.0.0.1", false],
    ["0x7f.0.0.1", false],
    ["0x0a000001", false],
    // IPv6: unique local, link-local, site-local, multicast, documentation.
    ["fc00::1", false],
    ["fd12:3456::1", false],
    ["fe80::1", false],
    ["fec0::1", false],
    ["ff02::1", false],
    ["2001:db8::1", false],
    // Tunnels and translation, which can reach private IPv4: NAT64, 6to4,
    // Teredo.
    ["64:ff9b::a00:1", false],
    ["64:ff9b:1::1", false],
    ["2002:a00:1::1", false],
    ["2001:0:4136:e378::1", false],
    // IPv4-mapped and IPv4-compatible.
    ["::ffff:10.0.0.1", false],
    ["::ffff:a00:1", false],
    ["::ffff:169.254.169.254", false],
    ["::a00:1", false],
    ["::10.0.0.1", false],
    ["::8.8.8.8", false],
    ["::", false],
    // SIIT: IPv4-translated, ::ffff:0:a.b.c.d.
    ["::ffff:0:a00:1", false],
    ["::ffff:0:10.0.0.1", false],
    ["::ffff:0:808:808", false],
    // Public.
    ["8.8.8.8", true],
    ["93.184.216.34", true],
    ["168.63.129.17", true],
    ["::ffff:8.8.8.8", true],
    ["2606:4700:4700::1111", true],
    ["2a00:1450:4001:80b::200e", true],
  ])("%s → %s", (address, allowed) => {
    expect(addressAllowed(address, false)).toBe(allowed);
  });

  test("loopback only where allowed, ::1 included", () => {
    for (const address of [
      "127.0.0.1",
      "127.1.2.3",
      "::1",
      "::ffff:127.0.0.1",
    ]) {
      expect(addressAllowed(address, false)).toBe(false);
      expect(addressAllowed(address, true)).toBe(true);
    }
    // The rest of ::/96 stays refused with loopback allowed.
    expect(addressAllowed("::2", true)).toBe(false);
  });
});

describe("urlProblem", () => {
  test.each([
    "https://0x0a000001/",
    "https://167772161/",
    "https://012.0.0.1/",
    "https://[::ffff:a00:1]/",
    "https://[::a00:1]/",
    "https://[::ffff:0:a00:1]/",
    "https://168.63.129.16/",
    "https://[fe80::1]/",
  ])("refuses %s, however the address is written", (url) => {
    expect(urlProblem(url, false)).toMatch(/public addresses/);
  });

  test("takes a public https URL", () => {
    expect(urlProblem("https://hooks.example.com/x", false)).toBeNull();
    expect(urlProblem("https://8.8.8.8/x", false)).toBeNull();
  });
});
