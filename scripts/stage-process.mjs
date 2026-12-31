/**
 * Runs one stage script in a process of its own.
 *
 * Not spawnSync: that freezes this process, so a signal sent to it alone, as
 * `docker stop` and most CI runners do, would end it and leave the stage, its
 * agent and its browser running.
 */
import { spawn } from "node:child_process";
import { SIGNAL_EXIT_CODES } from "./errors.mjs";

/**
 * @param {string[]} args the script and its arguments
 * @returns {Promise<{ status: number | null, signal: string | null, error?: Error, stoppedBy: string | null }>}
 *   `stoppedBy` is the signal that told this process to stop; the stage got it
 *   too and has ended
 */
export function runStageProcess(args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { stdio: "inherit" });
    let stoppedBy = null;
    const onSignal = name => {
      stoppedBy = name;
      // Ctrl+C in a terminal reaches the whole process group by itself.
      if (name !== "SIGINT" || !process.stdin.isTTY) child.kill(name);
    };
    const finish = result => {
      for (const name of Object.keys(SIGNAL_EXIT_CODES)) process.removeListener(name, onSignal);
      resolve({ ...result, stoppedBy });
    };
    for (const name of Object.keys(SIGNAL_EXIT_CODES)) process.on(name, onSignal);
    child.once("error", error => finish({ status: null, signal: null, error }));
    child.once("close", (status, signal) => finish({ status, signal }));
  });
}
