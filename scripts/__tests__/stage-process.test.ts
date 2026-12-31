import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runStageProcess } from "../stage-process.mjs";

const MODULE = pathToFileURL(resolve("scripts/stage-process.mjs")).href;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "stage-process-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function script(name: string, source: string) {
  const path = join(dir, name);
  writeFileSync(path, source);
  return path;
}

describe("runStageProcess as a stage that ends by itself", () => {
  it.each([0, 1, 4])("to be its exit code %i, stopped by nobody", async (code) => {
    expect(await runStageProcess([script("stage.mjs", `process.exit(${code});`)])).toEqual({ status: code, signal: null, stoppedBy: null });
  });
});

describe("runStageProcess as a run whose parent alone is told to stop", () => {
  it.each([
    ["SIGINT", false], ["SIGTERM", false], ["SIGHUP", false],
    // `kill -INT` from another terminal looks like Ctrl+C, which the stage would have got by itself.
    ["SIGINT", true],
  ] as const)("to be a stage that got the %s too, and a parent that waited for it (in a terminal: %s)", async (signal, inTerminal) => {
    const stage = script("stage.mjs", `
      process.on("${signal}", () => { console.log("the stage cleaned up"); process.exit(7); });
      setInterval(() => {}, 1000);
      console.log("the stage is running");
    `);
    const parent = script("parent.mjs", `
      import { runStageProcess } from ${JSON.stringify(MODULE)};
      Object.defineProperty(process.stdin, "isTTY", { value: ${inTerminal} });
      console.log(JSON.stringify(await runStageProcess([${JSON.stringify(stage)}])));
    `);
    const child = spawn(process.execPath, [parent], { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => {
      output += chunk;
      // To the parent only, as `docker stop` and most CI runners do.
      if (chunk.includes("the stage is running")) process.kill(child.pid ?? 0, constants.signals[signal]);
    });

    await once(child, "close");

    expect(output).toContain("the stage cleaned up");
    expect(JSON.parse(output.trim().split("\n").at(-1) ?? "")).toEqual({ status: 7, signal: null, stoppedBy: signal });
  });
});
