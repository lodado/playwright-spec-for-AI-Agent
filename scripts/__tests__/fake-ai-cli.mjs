/**
 * Stand-ins for `claude`, `codex` and `agent-browser` on PATH, so the adapters
 * can be tested without a model. They get an allow-listed environment, so the
 * place they record to is written into the scripts themselves.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Answers a judge session, and also a state detection. */
const ANSWER = { status: "pass", summary: "looked at the page", state: "TRIAL", confidence: "high", evidence: "Plan: Trial, 7 days left" };

/** How a fake AI CLI ends. */
const ENDINGS = {
  answer: `print(JSON.stringify(${JSON.stringify(ANSWER)}));`,
  "not json": `print("I could not decide.");`,
  crash: `process.stderr.write("boom"); process.exit(7);`,
  hang: `setInterval(() => {}, 1000);`,
  "hang and ignore SIGTERM": `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`,
  "take a checkpoint": `
    import(${JSON.stringify(new URL("../qa-checkpoint.mjs", import.meta.url).href)})
      .then(tool => tool.requestCheckpoint({ checkId: "chk_1", url: "http://page/" }))
      .then(taken => print(JSON.stringify({ status: "pass", summary: taken.evidenceRefs.join() })));`,
};

/**
 * A `codex sandbox` that runs what it is given, without the caller's environment.
 * What it closes, it closes by pointing the command at something that is not there.
 */
function sandboxSource(closes) {
  return `{
    const closed = {
      home: arg => arg === ${JSON.stringify(homedir())} ? "/nonexistent" : arg,
      network: arg => arg.startsWith('{"host"') ? '{"path":"/nonexistent"}' : arg,
      sockets: arg => arg.startsWith('{"path"') ? '{"path":"/nonexistent"}' : arg,
    };
    const command = process.argv.slice(process.argv.indexOf("--") + 1);
    const [program, ...args] = ${JSON.stringify(closes)}.reduce((given, what) => given.map(closed[what]), command);
    process.exit(require("node:child_process").spawnSync(program, args, { env: { PATH: "/usr/bin:/bin" } }).status);
  }`;
}

function cliSource({ name, dir, ending, sandbox }) {
  return `#!${process.execPath}
if (process.argv[2] === "sandbox") ${Array.isArray(sandbox) ? sandboxSource(sandbox) : `process.exit(${sandbox});`}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const print = text => process.stdout.write(${name === "claude" ? `JSON.stringify({ type: "result", result: text })` : "text"});
let stdin = "";
process.stdin.on("data", chunk => { stdin += chunk; }).on("end", () => {
  writeFileSync(${JSON.stringify(join(dir, `${name}.json`))}, JSON.stringify({
    args: process.argv.slice(2), env: process.env, cwd: process.cwd(), stdin,
    policy: JSON.parse(readFileSync(process.env.AGENT_BROWSER_ACTION_POLICY, "utf8")),
  }));
  appendFileSync(${JSON.stringify(join(dir, "pids"))}, process.pid + "\\n");
  appendFileSync(${JSON.stringify(join(dir, "events"))}, "agent\\n");
  ${ENDINGS[ending]}
});
`;
}

/** Like the real one, it leaves a daemon outside its caller's process group. */
function agentBrowserSource({ dir, attaches }) {
  return `#!${process.execPath}
const { spawn } = require("node:child_process");
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
if (process.argv[2] === "--version") process.exit(0);
const record =JSON.stringify({
  args: process.argv.slice(2), cdp: process.env.AGENT_BROWSER_CDP,
  policy: JSON.parse(readFileSync(process.env.AGENT_BROWSER_ACTION_POLICY, "utf8")),
});
writeFileSync(${JSON.stringify(join(dir, "agent-browser.json"))}, record);
if (!${attaches}) { process.stderr.write("cannot reach " + process.env.AGENT_BROWSER_CDP); process.exit(1); }
const daemon = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
daemon.unref();
appendFileSync(${JSON.stringify(join(dir, "pids"))}, daemon.pid + "\\n");
process.stdout.write("about:blank");
`;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {{ claude?: string | null, codex?: string | null, agentBrowser?: "attaches" | "refuses" | null }} [endings]
 *   how each program ends; null leaves it uninstalled
 * @param {number | Array<"home" | "network" | "sockets">} [sandbox] how `codex sandbox` exits, where 10
 *   says that the sandbox holds, or what it closes for a command that it really runs
 */
export function installFakeClis({ claude = "answer", codex = "answer", agentBrowser = "attaches" } = {}, sandbox = 10) {
  // Short names: a socket's whole path has to fit into about 100 bytes.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cli-")));
  const bin = join(dir, "bin");
  const temp = join(dir, "t");
  mkdirSync(bin);
  mkdirSync(temp);
  // Only node itself: the folder it lives in may also hold the real programs.
  symlinkSync(process.execPath, join(bin, "node"));
  const install = (name, source) => writeFileSync(join(bin, name), source, { mode: 0o755 });
  for (const [name, ending] of Object.entries({ claude, codex })) {
    if (ending) install(name, cliSource({ name, dir, ending, sandbox }));
  }
  if (agentBrowser) install("agent-browser", agentBrowserSource({ dir, attaches: agentBrowser === "attaches" }));

  return {
    /** The environment that makes a run find these programs, and only these. */
    env: { PATH: [bin, "/usr/bin", "/bin"].join(":"), TMPDIR: temp },
    /** A line for every agent that started, for tests that care about the order of things. */
    events: join(dir, "events"),
    call: name => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")),
    wasCalled: name => existsSync(join(dir, `${name}.json`)),
    /** What the run left behind: temp folders, and processes still running. */
    leftovers() {
      const pids = existsSync(join(dir, "pids"))
        ? readFileSync(join(dir, "pids"), "utf8").trim().split("\n").map(Number)
        : [];
      return { started: pids.length, folders: readdirSync(temp), processes: pids.filter(isAlive) };
    },
    remove() {
      for (const pid of this.leftovers().processes) process.kill(pid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
