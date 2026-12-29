import { expect, test } from "bun:test";
import { checkAddress, isPublic, localLookup, PageError, publicLookup } from "../src/server/page-address.ts";

const KERFL = 4455;
const refusal = (address: string): string => {
  try {
    checkAddress(address, [KERFL, 4466]);
  } catch (error) {
    if (error instanceof PageError) return error.message;
    throw error;
  }
  return "opened";
};
const looked = (lookup: typeof publicLookup, host: string, options: object = {}) =>
  new Promise<{ error: Error | null; address: unknown; family?: number }>((resolve) => lookup(host, options, (error, address, family) => resolve({ error, address, family })));

test("opens public sites, and dev servers on this computer under every name for it", () => {
  for (const address of ["https://example.com/a?b=1", "http://docs.example.org:8080/", "https://93.184.216.34/", "https://[2606:2800:220:1::1]/"]) {
    expect(checkAddress(address, [KERFL]).place).toBe("public");
  }
  for (const address of ["http://localhost:3000/", "http://app.localhost:3000", "https://localhost", "http://127.0.0.1:5173/x", "http://127.1.2.3:8000", "http://[::1]:3000/", "http://0.0.0.0:3000/", "http://localhost./"]) {
    expect(checkAddress(address, [KERFL]).place).toBe("local");
  }
});

test("refuses KerfL's own ports, however this computer is written", () => {
  for (const host of ["localhost", "LOCALHOST", "localhost.", "kerfl.localhost", "127.0.0.1", "127.9.9.9", "0.0.0.0", "2130706433", "0x7f.1", "017700000001", "[::1]", "[::]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]"]) {
    expect(refusal(`http://${host}:4455/api/state`)).toContain("Port 4455 is KerfL itself");
    expect(refusal(`https://${host}:4466/`)).toContain("Port 4466 is KerfL itself");
  }
});

test("refuses ports on this computer that are not a dev server's", () => {
  expect(refusal("http://localhost:631/")).toContain("belongs to the system");
  expect(refusal("http://localhost:22/")).toContain("belongs to the system");
  expect(refusal("http://127.0.0.1:9222/json")).toContain("is where a browser or Node is debugged");
  expect(refusal("http://127.0.0.1:9229/json")).toContain("is where a browser or Node is debugged");
});

test("refuses the rest of the local network", () => {
  for (const host of ["192.168.1.1", "10.0.0.8", "172.16.4.4", "172.31.255.1", "169.254.169.254", "100.64.0.1", "224.0.0.1", "255.255.255.255", "[fe80::1]", "[fd00::1]", "[::ffff:192.168.1.1]", "[64:ff9b::a00:1]", "router", "nas.local", "wiki.corp", "printer.lan", "fritz.home.arpa"]) {
    expect(refusal(`http://${host}/`)).toContain("This address is on the local network");
  }
});

test("opens nothing but web addresses, and none with a sign-in in it", () => {
  for (const address of ["file:///etc/hosts", "FILE:///etc/hosts", "data:text/html,hi", "javascript:alert(1)", "ftp://example.com/", "blob:https://example.com/1", "about:blank", "view-source:https://example.com"]) {
    expect(refusal(address)).toBe("The page reader opens only http and https addresses.");
  }
  expect(refusal("https://ada:secret@example.com/")).toContain("Leave the user name and password out");
  expect(refusal("https://ada@example.com/")).toContain("Leave the user name and password out");
  for (const address of ["", "example.com/docs", "/etc/hosts", "http://"]) expect(refusal(address)).toContain("This is not a web address");
});

test("an address counts as public only when it can belong to a site", () => {
  for (const address of ["93.184.216.34", "172.32.0.1", "2606:2800:220:1::1", "::ffff:93.184.216.34"]) expect(isPublic(address)).toBe(true);
  for (const address of ["127.0.0.1", "::1", "::ffff:10.0.0.1", "::ffff:a00:1", "2002:7f00:1::", "fd12::1", "not an address", ""]) expect(isPublic(address)).toBe(false);
});

test("a public name that leads to this computer gets no address to connect to", async () => {
  // The system knows this name without asking a server, so the test needs no network.
  for (const options of [{}, { all: true }]) {
    const { error, address } = await looked(publicLookup, "localhost", options);
    expect(error?.message).toContain("This name leads to this computer or the local network");
    expect(address).toEqual("all" in options ? [] : "");
  }
});

test("a dev server is looked for on both loopback addresses", async () => {
  expect((await looked(localLookup, "app.localhost", { all: true })).address).toEqual([
    { address: "127.0.0.1", family: 4 },
    { address: "::1", family: 6 },
  ]);
  expect(await looked(localLookup, "app.localhost")).toEqual({ error: null, address: "127.0.0.1", family: 4 });
});
