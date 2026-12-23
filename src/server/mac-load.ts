import { availableParallelism, loadavg } from "node:os";

/**
 * Jobs waiting per processor core, averaged over a minute. Up to here a head start still paid off when measured: turns
 * start slowest on a loaded Mac, and a head start costs it under 2 seconds of one core.
 */
const BUSY_LOAD_PER_CORE = 2;
/** macOS's own scale: 1 is normal, 2 a warning, 4 critical. */
const NORMAL_MEMORY_PRESSURE = 1;

/** Whether this Mac has no room for work that may turn out not to be needed. */
export async function isMacBusy(loadPerCore = loadavg()[0]! / availableParallelism(), pressure = memoryPressure): Promise<boolean> {
  return loadPerCore >= BUSY_LOAD_PER_CORE || (await pressure()) > NORMAL_MEMORY_PRESSURE;
}

async function memoryPressure(): Promise<number> {
  if (process.platform !== "darwin") return NORMAL_MEMORY_PRESSURE;
  const probe = Bun.spawn(["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  return Number(await new Response(probe.stdout).text());
}
