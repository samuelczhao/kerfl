/**
 * Checks that a run of `flows.ts` leaves nothing behind however it ends: no engine, no browser, no stand-in, no listener and
 * no temp folder. It starts a real run for each way to end, and prints what ran before and what is left afterwards.
 *
 *   bun scripts/flow-ends.ts [--end finished,check,exception,SIGINT,SIGTERM,SIGHUP,SIGKILL,tree] [--flows <another flows.ts>]
 *
 * With `tree` the run and all that it started get SIGKILL at once, as when an agent's command is stopped. It ends with 1 when
 * something was left. What was left it stops and removes itself.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { option, playwrightFolder } from "./stand-in.ts";

const ENDS = ["finished", "check", "exception", "SIGINT", "SIGTERM", "SIGHUP", "SIGKILL", "tree"] as const;
type End = (typeof ENDS)[number];

/** How long after its end nothing of a run may be left. */
const GONE_WITHIN_MS = 5000;
const flows = resolve(option("flows", join(import.meta.dir, "flows.ts")));
const checkout = resolve(import.meta.dir, "..");
const folder = mkdtempSync(join(tmpdir(), "kerfl-flow-ends-"));

interface Process {
  pid: number;
  parent: number;
  command: string;
}

function processes(): Process[] {
  const lines = Bun.spawnSync(["ps", "-axww", "-o", "pid=,ppid=,command="]).stdout.toString().trim().split("\n");
  return lines.map((line) => {
    const [, pid, parent, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)!;
    return { pid: Number(pid), parent: Number(parent), command: command! };
  });
}

/** What the run `pid` started, and what those started, as far as it is running now. */
function startedBy(pid: number, all: Process[]): Process[] {
  const own = all.filter(({ parent }) => parent === pid);
  return own.flatMap((entry) => [entry, ...startedBy(entry.pid, all)]);
}

/** The ports at which these processes listen, as "pid port". */
function listeners(pids: number[]): string[] {
  if (pids.length === 0) return [];
  const lines = Bun.spawnSync(["lsof", "-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", pids.join(","), "-F", "pn"]).stdout.toString().split("\n");
  let pid = "";
  return lines.flatMap((line) => (line.startsWith("p") ? ((pid = line.slice(1)), []) : line.startsWith("n") ? [`${pid} ${line.slice(1)}`] : []));
}

/** A checkout like this one, but the engine of the part `unsent` ends as it starts, as one does whose port is taken. */
function withoutOneEngine(): string {
  const root = join(folder, "checkout");
  mkdirSync(join(root, "src/server"), { recursive: true });
  writeFileSync(
    join(root, "src/server/index.ts"),
    `if (process.env.KERFL_HOME!.endsWith("-unsent")) process.exit(1);\nawait import(${JSON.stringify(join(checkout, "src/server/index.ts"))});\n`,
  );
  return root;
}

/** Written once the engines of a run are up, for `withoutChromium`. */
const enginesUp = join(folder, "engines-up");

/** A Playwright whose Chromium fails to launch, once WebKit's engines are up. */
function withoutChromium(): string {
  const real = join(playwrightFolder(), "node_modules/playwright-core/index.mjs");
  const target = join(folder, "playwright/node_modules/playwright-core");
  mkdirSync(target, { recursive: true });
  writeFileSync(
    join(target, "index.mjs"),
    `export { webkit } from ${JSON.stringify(real)};\nexport const chromium = { executablePath: () => "/bin/sh", launch: async () => { while (!(await Bun.file(${JSON.stringify(enginesUp)}).exists())) await Bun.sleep(100); throw new Error("Chromium does not launch, for this check."); } };\n`,
  );
  return join(folder, "playwright");
}

async function until(ok: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (ok()) return true;
  return ok();
}

const short = (command: string) => (command.length > 150 ? `${command.slice(0, 150)}…` : command);

/** Starts a run, ends it in one way, and says whether nothing of it was left a few seconds later. */
async function leavesNothing(end: End): Promise<boolean> {
  const byItself = ["finished", "check", "exception"].includes(end);
  const args = {
    finished: ["--part", "unsent,gateway"],
    check: ["--part", "unsent,gateway", "--root", withoutOneEngine()],
    exception: ["--part", "talk,look"],
  }[end as string] ?? ["--part", "talk,look,side"];
  const env = { ...process.env, ...(end === "exception" ? { KERFL_PLAYWRIGHT: withoutChromium() } : {}) };
  console.log(`\n== ${end}: bun ${[flows.slice(checkout.length + 1) || flows, ...args].join(" ")}`);
  const run = Bun.spawn(["bun", flows, ...args], { cwd: checkout, env, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  const own = join(tmpdir(), `kerfl-flows-${run.pid}`);
  const seen = new Map<number, Process>();
  const ports = new Set<string>();
  const engines = () => [...seen.values()].filter(({ command }) => command.startsWith(`${own}/engine`));
  const look = () => {
    for (const entry of startedBy(run.pid, processes())) if (!/^\(|^(ps|git|bun build) /.test(entry.command)) seen.set(entry.pid, entry);
    for (const listener of listeners(engines().map(({ pid }) => pid))) ports.add(listener);
  };
  const browsers = () => [...seen.values()].filter(({ parent, command }) => parent === run.pid && /playwright|webkit|chromium/i.test(command));
  if (byItself) {
    for (; run.exitCode === null; await Bun.sleep(200)) {
      look();
      if (end === "exception" && ports.size >= 2) writeFileSync(enginesUp, "");
    }
  } else {
    const up = await until(() => (look(), ports.size >= 6 && browsers().length >= 2), 60_000);
    await Bun.sleep(1500);
    look();
    if (!up) console.log("Not all of the run was up before it was ended.");
    if (end === "tree") for (const { pid } of [...startedBy(run.pid, processes()), run]) try { process.kill(pid, "SIGKILL"); } catch {}
    else process.kill(run.pid, end as NodeJS.Signals);
  }
  const endedAt = Date.now();
  /** What the run started, and all that has its folder in its command, whoever started it. */
  const left = () => processes().filter(({ pid, command }) => pid === run.pid || seen.get(pid)?.command === command || command.includes(own));
  console.log(`before the end: ${engines().length} engines, ${browsers().length} browsers and ${seen.size - engines().length - browsers().length} other processes of the run ${run.pid}`);
  console.log(`listeners: ${[...ports].map((port) => port.replace(" 127.0.0.1", "")).join(" ")}`);
  const gone = await until(() => left().length === 0 && !existsSync(own), GONE_WITHIN_MS);
  const took = ((Date.now() - endedAt) / 1000).toFixed(1);
  const leftovers = left();
  const listening = listeners([...seen.keys()]);
  console.log(`ps -ax, of the run, ${took} s after its end: ${leftovers.length === 0 ? "nothing" : `\n${leftovers.map(({ pid, parent, command }) => `  ${pid} ${parent} ${short(command)}`).join("\n")}`}`);
  console.log(`lsof -iTCP -sTCP:LISTEN, of the run: ${listening.length === 0 ? "nothing" : listening.join(", ")}`);
  console.log(`${own}: ${existsSync(own) ? "still there" : "gone"}`);
  for (const { pid } of leftovers) process.kill(pid, "SIGKILL");
  await run.exited;
  const [out, err] = await output;
  rmSync(own, { recursive: true, force: true });
  const said = `${out}\n${err}`.split("\n").filter((line) => /passed,|^FAIL|^error:/.test(line));
  console.log(`it ended with ${run.signalCode ?? run.exitCode}${said.length > 0 ? ` and said:\n  ${said.map(short).join("\n  ")}` : ""}`);
  const expected = { finished: run.exitCode === 0, check: run.exitCode === 1 && /^FAIL .* unsent/m.test(out), exception: run.exitCode === 1 && err.includes("Chromium does not launch") }[end as string] ?? run.exitCode !== 0;
  if (!expected) console.log("That is not the end this was to check.");
  const ok = gone && expected && engines().length > 0 && ports.size > 0;
  console.log(ok ? `ok ${end}` : `FAIL ${end}`);
  return ok;
}

const failed: string[] = [];
try {
  for (const end of option("end", ENDS.join(",")).split(",") as End[]) if (!(await leavesNothing(end))) failed.push(end);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
console.log(failed.length === 0 ? "\nNothing was left of any run." : `\nSomething was wrong after: ${failed.join(", ")}`);
process.exit(failed.length === 0 ? 0 : 1);
