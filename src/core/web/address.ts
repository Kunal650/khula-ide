/** Which addresses the agent may be sent to at all. */
import { BlockList, isIP } from "node:net";
import { CoreError } from "../../shared/protocol.ts";

const MAX_URL = 2_000;

const closed = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) closed.addSubnet(net, prefix, "ipv4");
// Of IPv6 only 2000::/3 is on the internet, without the parts that lead to IPv4 or are set aside.
for (const [net, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) closed.addSubnet(net, prefix, "ipv6");
const open6 = new BlockList();
open6.addSubnet("2000::", 3, "ipv6");

/** Not this computer and not the network it is in, where a page could be a router or somebody's server. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4: return !closed.check(address, "ipv4");
    case 6: return !address.includes("%") && open6.check(address, "ipv6") && !closed.check(address, "ipv6");
    default: return false;
  }
}

/** One spelling for each address. Throws for what is not a plain web address. */
export function parseWebUrl(input: string): URL {
  const bad = (why: string): never => { throw new CoreError("bad-request", why); };
  if (input.length > MAX_URL) bad(`The address is longer than ${MAX_URL} characters.`);
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return bad("This is not a full web address. It starts with https://.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") bad("Only addresses that start with https:// or http:// can be read.");
  if (url.username || url.password) bad("An address with a user name or password in it is not read.");
  url.hash = "";
  // "example.com." is the same server, and would get around a rule.
  const name = url.hostname.replace(/\.+$/, "");
  if (!name) bad("The address names no server.");
  if (name !== url.hostname) url.hostname = name;
  if (/(^|\.)(localhost|local|internal|home\.arpa)$/.test(name) || (!name.includes(".") && !name.includes(":"))) bad(LOCAL);
  const literal = name.replace(/^\[(.*)\]$/, "$1");
  if (isIP(literal) && !isPublicAddress(literal)) bad(LOCAL);
  return url;
}

export const LOCAL = "This address is on this computer or in its own network, which this tool does not read. For a server of the project, use run_command.";

/** The same server, also with or without "www.", and not from https back to http. */
export function isSameSite(from: URL, to: URL): boolean {
  const plain = (url: URL): string => url.host.replace(/^www\./, "");
  return plain(from) === plain(to) && !(from.protocol === "https:" && to.protocol === "http:");
}
