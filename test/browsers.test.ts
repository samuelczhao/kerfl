import { expect, test } from "bun:test";
import { askMacOS, WebLinkApps } from "../src/server/browsers.ts";

const onMac = process.platform === "darwin";

test.if(onMac)("macOS names Safari as an app for web links, and no app that opens something else", async () => {
  const ids = (await askMacOS()).map((id) => id.toLowerCase());
  expect(ids).toContain("com.apple.safari");
  for (const other of ["com.apple.finder", "com.apple.mail", "com.apple.MobileSMS", "com.apple.TextEdit", "com.apple.Notes"]) expect(ids).not.toContain(other.toLowerCase());
});

test("an id counts however it is capitalised", async () => {
  const apps = new WebLinkApps(async () => ["com.Example.Browser"]);
  expect(await apps.among([{ bundleId: "com.example.browser" }, { bundleId: "com.example.chat", pid: 1 }])).toEqual(new Set(["com.example.browser"]));
});

test("a failed or empty answer is an error, not a list without browsers, and the next question asks again", async () => {
  const answers = [async () => Promise.reject(new Error("no")), async () => [], async () => ["com.example.browser"]];
  const apps = new WebLinkApps(() => answers.shift()!());
  const running = [{ bundleId: "com.example.browser", pid: 1 }];
  for (let i = 0; i < 2; i++) await expect(apps.among(running)).rejects.toThrow("could not ask macOS");
  expect(await apps.among(running)).toEqual(new Set(["com.example.browser"]));
});

test("an app that does not run is asked about each time, since it can change before it starts", async () => {
  const registered = ["com.apple.Safari"];
  const apps = new WebLinkApps(async () => registered);
  expect((await apps.among([{ bundleId: "com.example.later" }])).size).toBe(0);
  registered.push("com.example.later");
  expect((await apps.among([{ bundleId: "com.example.later" }])).size).toBe(1);
});
