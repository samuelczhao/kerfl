import { lookup, type LookupAddress } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * A refusal or problem that the agent should read and act on. `needsChrome` when the user's own browser is the way on. The
 * message reaches the agent as KerfL's words, so nothing a site chose may be in it, not even an address it led to: that goes
 * into `said`, which is shown as coming from the page.
 */
export class PageError extends Error {
  constructor(
    message: string,
    readonly needsChrome = false,
    readonly said = "",
  ) {
    super(message);
  }
}

/** Where a page comes from: this computer, where a session's dev servers run, or the open internet. */
export type Place = "local" | "public";

const WEB_PORTS = [80, 443];
/** Below this only the system's own services listen, such as the printer pages on 631. */
const FIRST_USER_PORT = 1024;
/** Where Chrome and Node are debugged by custom. Whoever reads the first can list the user's tabs and steer them. */
const DEBUG_PORTS = [9222, 9229];

const LOOPBACK = blockList(["127.0.0.0/8", "0.0.0.0/32", "::1/128", "::/128"]);
/**
 * Addresses that lead to no public site. 198.18.0.0/15 is not among them although no site is there: network tools that
 * answer name lookups themselves hand out addresses from it for every site, and nothing could be read behind one.
 */
const NOT_PUBLIC = blockList([
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/128",
  "::1/128",
  "2001::/32",
  "2002::/16",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
]);
/** Endings of names that only a local network knows. */
const LOCAL_ENDING = /\.(local|internal|intranet|lan|home|corp|private|home\.arpa)$/;

function blockList(ranges: string[]): BlockList {
  const list = new BlockList();
  for (const range of ranges) {
    const [address, bits] = range.split("/") as [string, string];
    list.addSubnet(address, Number(bits), address.includes(":") ? "ipv6" : "ipv4");
  }
  return list;
}

/** The IPv4 address inside an IPv6 one that only wraps it, or the address as it is. */
function unwrapped(address: string): string {
  const inner = address.toLowerCase().match(/^(?:::ffff:|64:ff9b::)(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|([\d.]+))$/);
  if (!inner) return address;
  if (inner[3]) return inner[3];
  const [high, low] = [parseInt(inner[1]!, 16), parseInt(inner[2]!, 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function isIn(list: BlockList, address: string): boolean {
  const plain = unwrapped(address);
  return list.check(plain, isIP(plain) === 6 ? "ipv6" : "ipv4");
}

/** Whether an IP address may belong to a public site. */
export function isPublic(address: string): boolean {
  return isIP(address) !== 0 && !isIn(NOT_PUBLIC, address);
}

/**
 * Decides whether the reader may open an address, and where it leads. On this computer it opens what a session would reach
 * as a dev server: `localhost`, a name ending in `.localhost` or a loopback address, on a web port or one from 1024 up.
 * `closedPorts` are KerfL's own. The rest of the local network is refused, since what is there, such as a router's
 * settings, is not what a session is working on.
 * @throws {PageError} when it may not.
 */
export function checkAddress(address: string | URL, closedPorts: readonly number[]): { url: URL; place: Place } {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new PageError("This is not a web address. A full one starts with http or https, such as https://example.com/docs.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new PageError("The page reader opens only http and https addresses.");
  if (url.username || url.password) throw new PageError("The page reader signs in nowhere. Leave the user name and password out of the address.");

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
  const isAddress = isIP(host) !== 0;
  if (host === "localhost" || host.endsWith(".localhost") || (isAddress && isIn(LOOPBACK, host))) {
    if (closedPorts.includes(port)) throw new PageError(`Port ${port} is KerfL itself, where the user approves what agents do. The page reader does not open it.`);
    if (DEBUG_PORTS.includes(port)) throw new PageError(`Port ${port} is where a browser or Node is debugged. The page reader does not open it.`);
    if (port < FIRST_USER_PORT && !WEB_PORTS.includes(port)) throw new PageError(`Port ${port} belongs to the system and not to a dev server. The page reader does not open it.`);
    return { url, place: "local" };
  }
  if (isAddress ? !isPublic(host) : !host.includes(".") || LOCAL_ENDING.test(host)) {
    throw new PageError("This address is on the local network. There the page reader opens only dev servers on this computer, as http://localhost and a port.");
  }
  return { url, place: "public" };
}

/**
 * Looks up a public site's name for the connection that is about to be made, and refuses one that leads to this computer
 * or the local network. The connection uses this very answer, so the name cannot lead elsewhere a moment later.
 */
export const publicLookup: LookupFunction = (host, options, done) => {
  lookup(host, { ...options, all: true }, (error, found) => {
    if (error) return answer(error, [], options, done);
    if (found.every(({ address }) => isPublic(address))) return answer(null, found, options, done);
    answer(new PageError("This name leads to this computer or the local network. The page reader opens a dev server only as http://localhost and a port."), [], options, done);
  });
};

/** Dev servers listen on either kind of loopback address, and the system does not know every name that ends in .localhost. */
export const localLookup: LookupFunction = (_host, options, done) => {
  const found = [
    { address: "127.0.0.1", family: 4 },
    { address: "::1", family: 6 },
  ];
  answer(null, found, options, done);
};

function answer(error: Error | null, found: LookupAddress[], options: { all?: boolean }, done: Parameters<LookupFunction>[2]): void {
  if (options.all) done(error, found);
  else done(error, found[0]?.address ?? "", found[0]?.family);
}
