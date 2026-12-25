// Which addresses are of the internet, for whatever goes out on an agent's
// behalf: a connector (src/core/remote-mcp/reach.ts) and the runner's way out
// (src/runner/way-out.ts), whose image takes this file and net.ts as they are.
import { BlockList, isIP } from "node:net";

import { blockedAddress } from "./net.ts";

export const family = (ip: string): "ipv4" | "ipv6" =>
  isIP(ip) === 6 ? "ipv6" : "ipv4";

export const blocks = (
  ranges: readonly (readonly [string, number])[]
): BlockList => {
  const list = new BlockList();
  for (const [net, bits] of ranges) {
    list.addSubnet(net, bits, family(net));
  }
  return list;
};

// What blockedAddress leaves out: documentation and protocol ranges, tunnels,
// and every IPv6 address that is not global unicast.
const RESERVED = blocks([
  ["192.0.2.0", 24],
  // Azure's own, reached from every machine there.
  ["168.63.129.16", 32],
  ["192.88.99.0", 24],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
]);
const GLOBAL_V6 = blocks([["2000::", 3]]);

export function publicAddress(ip: string): boolean {
  if (isIP(ip) === 0 || blockedAddress(ip) || RESERVED.check(ip, family(ip))) {
    return false;
  }
  return family(ip) === "ipv4" || GLOBAL_V6.check(ip, "ipv6");
}
