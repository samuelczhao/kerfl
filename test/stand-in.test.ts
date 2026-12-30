import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "kerfl-stand-in-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** A script that takes a folder for its run, starts what plays an engine out of it, and then ends as its argument says or waits. */
const script = join(folder, "run.ts");
writeFileSync(
  script,
  `import { writeFileSync } from "node:fs";
import { runFolder } from ${JSON.stringify(join(import.meta.dir, "../scripts/stand-in.ts"))};
const [, , end, deaf] = process.argv;
const own = runFolder("test");
writeFileSync(own + "/engine", "#!/bin/sh\\n" + (deaf ? "trap '' TERM\\n" : "") + "echo up\\nwhile :; do sleep 0.2; done\\n", { mode: 0o755 });
const engine = Bun.spawn([own + "/engine"]);
await engine.stdout.getReader().read();
console.log(JSON.stringify({ own, engine: engine.pid }));
if (end === "finishes") process.exit(0);
if (end === "throws") throw new Error("Made up.");
await Bun.sleep(60_000);
`,
);

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Runs the script to its end, and says what is left once its folder is gone or ten seconds have passed. */
async function run(end: string, deaf = "") {
  const started = Bun.spawn(["bun", script, end, deaf], { stderr: "ignore" });
  const { value } = await started.stdout.getReader().read();
  const { own, engine } = JSON.parse(new TextDecoder().decode(value)) as { own: string; engine: number };
  const bystander = Bun.spawn(["/bin/sh", "-c", `while :; do sleep 0.2; done; ls ${own}/engine`]);
  if (end.startsWith("SIG")) started.kill(end as NodeJS.Signals);
  await started.exited;
  for (let tries = 0; existsSync(own) && tries < 100; tries++) await Bun.sleep(100);
  const left = { engine: isAlive(engine), folder: existsSync(own), bystander: isAlive(bystander.pid) };
  bystander.kill();
  return left;
}

test.concurrent.each(["finishes", "throws", "SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"])("nothing is left of a run that ends this way: %s", async (end) => {
  expect(await run(end)).toEqual({ engine: false, folder: false, bystander: true });
}, 20_000);

test.concurrent("an engine that does not stop when asked is killed", async () => {
  expect(await run("SIGKILL", "deaf")).toEqual({ engine: false, folder: false, bystander: true });
}, 20_000);
