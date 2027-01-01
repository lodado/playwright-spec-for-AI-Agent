import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetProjectConfigForTests } from "../hermes-qa-project-config.mjs";
import { readLedger } from "../qa-run-ledger.mjs";
import {
  extractBuildId,
  needsReview,
  parseReviewOn,
  run,
  worstExitCode,
} from "../run-page-qa-nightly.mjs";
import { writeCurrentSpecDocs } from "./spec-doc-fixture.mjs";
import { ledgerIo } from "./test-node-io.mjs";

const SPEC = {
  scenarios: [
    { scenarioId: "s1", sourceFile: "s1.spec.ts", tests: [{ title: "renders", liveRunPolicy: "executable-readonly" }] },
  ],
};

let root: string;

function configFile(body: string) {
  writeFileSync(join(root, "playwright-spec-for-ai-agent.config.mjs"), body);
}

function outputDir(page: string) {
  const dir = join(root, "qa", page);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeSpec(page: string) {
  writeFileSync(join(outputDir(page), `${page}-qa-spec.json`), JSON.stringify(SPEC));
}

function writeSpecDoc(page: string, then: string) {
  const specDir = join(root, "src", "page", page, "__tests__");
  mkdirSync(specDir, { recursive: true });
  writeCurrentSpecDocs(join(specDir, `${page}.qa-spec`), {
    page,
    definition: SPEC,
    body: `Given: the page is open\nWhen: read the badge\n${then}; mutations: 0\nNever: no badge`,
  });
}

function writeJudgment(page: string, judgment: Record<string, unknown>) {
  writeFileSync(
    join(outputDir(page), `${page}-hermes-judgment.json`),
    JSON.stringify({ artifactKind: "judgment", page, ...judgment })
  );
}

/** Records every spawned stage and returns the exit code the test scripted. */
function recorder(codes: Record<string, number> = {}) {
  const calls: Array<{ script: string; args: string[] }> = [];
  const spawn = (script: string, args: string[]) => {
    calls.push({ script, args });
    return codes[script] ?? 0;
  };
  return {
    spawn,
    calls,
    stages: () => calls.map(call => call.script),
  };
}

const ARGS = () => [`--project-root=${root}`, "--output-dir={root}/qa/{page}"];

beforeEach(() => {
  resetProjectConfigForTests();
  root = mkdtempSync(join(tmpdir(), "nightly-"));
  configFile(`export default {
    pages: {
      dashboard: { targetPath: "/dashboard" },
      pricing: { targetPath: "/pricing" },
    },
  };`);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetProjectConfigForTests();
});

describe("worstExitCode", () => {
  it("prefers an environment failure over a verdict failure", () => {
    expect(worstExitCode([3, 1])).toBe(3);
    expect(worstExitCode([1, 3])).toBe(3);
  });

  it("prefers any failure over success, and agent-output over a verdict", () => {
    expect(worstExitCode([0, 1, 0])).toBe(1);
    expect(worstExitCode([1, 4])).toBe(4);
    expect(worstExitCode([])).toBe(0);
    expect(worstExitCode([0, 0])).toBe(0);
  });

  it("treats an unrecognised exit code as the worst outcome", () => {
    expect(worstExitCode([3, 137])).toBe(137);
  });
});

describe("--review-on", () => {
  it("defaults to always and rejects an unknown mode", () => {
    expect(parseReviewOn([])).toBe("always");
    expect(parseReviewOn(["--review-on=fail"])).toBe("fail");
    expect(parseReviewOn(["--skip-review"])).toBe("never");
    expect(() => parseReviewOn(["--review-on=maybe"])).toThrow(/Unknown --review-on/);
  });

  it("needs no review for a clean pass under fail, but does for a failing check", () => {
    expect(needsReview({ status: "pass", checks: [{ result: "pass" }] }, "fail")).toBe(false);
    expect(needsReview({ status: "pass", checks: [{ result: "fail" }] }, "fail")).toBe(true);
    expect(needsReview({ status: "manual_review", checks: [] }, "fail")).toBe(true);
    expect(needsReview(null, "fail")).toBe(true);
    expect(needsReview({ status: "pass" }, "always")).toBe(true);
    expect(needsReview({ status: "fail" }, "never")).toBe(false);
  });
});

describe("issue filing stage", () => {
  it("runs only under --with-issues, and never forwards the flag to a stage", async () => {
    writeSpec("dashboard");
    writeJudgment("dashboard", { status: "fail", checks: [{ item: "a", result: "fail" }] });
    const spawned = recorder();

    await run([...ARGS(), "--page=dashboard"], { spawn: spawned.spawn });
    expect(spawned.stages()).not.toContain("page-qa-issues.mjs");

    const withIssues = recorder();
    await run([...ARGS(), "--page=dashboard", "--with-issues"], {
      spawn: withIssues.spawn,
    });

    expect(withIssues.stages()).toContain("page-qa-issues.mjs");
    for (const call of withIssues.calls) {
      expect(call.args).not.toContain("--with-issues");
    }
  });

  it("counts a filing failure in the worst exit code without masking the verdict", async () => {
    writeSpec("dashboard");
    writeJudgment("dashboard", { status: "pass", checks: [{ item: "a", result: "pass" }] });
    const spawned = recorder({ "page-qa-issues.mjs": 3 });

    const code = await run([...ARGS(), "--page=dashboard", "--with-issues"], {
      spawn: spawned.spawn,
    });

    expect(code).toBe(3);
  });

  // The run record tells it that the review never finished. It decides by itself
  // what the passes of that run are worth, also when it runs another day.
  it.each(["pass", "fail"])("runs after a review that broke too, on a %s", async status => {
    writeSpec("dashboard");
    writeJudgment("dashboard", { status, checks: [{ item: "a", result: status }] });
    const spawned = recorder({ "run-hermes-judge-review.mjs": 4 });

    const code = await run([...ARGS(), "--page=dashboard", "--with-issues"], { spawn: spawned.spawn });

    expect(code).toBe(4);
    expect(spawned.stages()).toContain("page-qa-issues.mjs");
  });
});

describe("review gating", () => {
  it("doubts a clean pass too, since nobody else looks at it again", async () => {
    writeSpec("dashboard");
    writeJudgment("dashboard", { status: "pass", checks: [{ item: "a", result: "pass" }] });
    const spawned = recorder();

    await run([...ARGS(), "--page=dashboard"], { spawn: spawned.spawn });

    expect(spawned.stages()).toContain("run-hermes-judge-review.mjs");
  });

  it("skips the review agent for a clean pass under --review-on=fail", async () => {
    writeSpec("dashboard");
    writeJudgment("dashboard", { status: "pass", checks: [{ item: "a", result: "pass" }] });
    const spawned = recorder();

    const code = await run([...ARGS(), "--page=dashboard", "--review-on=fail"], { spawn: spawned.spawn });

    expect(code).toBe(0);
    expect(spawned.stages()).not.toContain("run-hermes-judge-review.mjs");
    expect(spawned.stages()).toContain("run-hermes-page-judge.mjs");
  });

  it("runs the review agent under --review-on=fail when the verdict failed", async () => {
    writeSpec("dashboard");
    writeJudgment("dashboard", { status: "fail", checks: [{ item: "a", result: "fail" }] });
    const spawned = recorder();

    await run([...ARGS(), "--page=dashboard", "--review-on=fail"], { spawn: spawned.spawn });

    expect(spawned.stages()).toContain("run-hermes-judge-review.mjs");
  });

  it("reviews a failing verdict, which is the outcome the reviewer exists for", async () => {
    writeSpec("dashboard");
    writeJudgment("dashboard", { status: "fail", checks: [{ item: "a", result: "fail" }] });
    // Exit 1 is the judge reporting a verdict, not the judge breaking.
    const spawned = recorder({ "run-hermes-page-judge.mjs": 1 });

    const code = await run([...ARGS(), "--page=dashboard"], { spawn: spawned.spawn });

    expect(code).toBe(1);
    expect(spawned.stages()).toContain("run-hermes-judge-review.mjs");
  });

  it("does not review a judge run that failed", async () => {
    writeSpec("dashboard");
    const spawned = recorder({ "run-hermes-page-judge.mjs": 3 });

    const code = await run([...ARGS(), "--page=dashboard"], { spawn: spawned.spawn });

    expect(code).toBe(3);
    expect(spawned.stages()).not.toContain("run-hermes-judge-review.mjs");
  });
});

describe("abstract-ai gating", () => {
  it("never rewrites a spec document that exists, and judges against it", async () => {
    writeSpec("dashboard");
    writeSpecDoc("dashboard", "Then: the badge says Pro");
    writeJudgment("dashboard", { status: "pass", checks: [] });
    const spawned = recorder();

    await run([...ARGS(), "--page=dashboard"], { spawn: spawned.spawn });

    expect(spawned.stages()).toEqual([
      "extract-page-e2e-spec.mjs",
      "run-hermes-page-judge.mjs",
      "run-hermes-judge-review.mjs",
    ]);
  });

  it("updates an existing document only under --force-abstract", async () => {
    writeSpec("dashboard");
    writeSpecDoc("dashboard", "Then: the badge says Pro");
    writeJudgment("dashboard", { status: "pass", checks: [] });
    const spawned = recorder();

    await run([...ARGS(), "--page=dashboard", "--force-abstract"], { spawn: spawned.spawn });

    expect(spawned.stages()).toEqual([
      "extract-page-e2e-spec.mjs",
      "run-hermes-spec-abstractor.mjs",
      "run-hermes-page-judge.mjs",
      "run-hermes-judge-review.mjs",
    ]);
  });

  it("writes the document of a page that has none, and says nobody reviewed it", async () => {
    writeSpec("dashboard");
    const spawned = recorder();

    await run([...ARGS(), "--page=dashboard"], { spawn: spawned.spawn });

    expect(spawned.stages()).toContain("run-hermes-spec-abstractor.mjs");
    expect(vi.mocked(console.warn).mock.calls.flat().join("\n")).toContain("Nobody has reviewed them");
  });

  it("writes no document under --skip-abstract-ai, even for a page that has none", async () => {
    writeSpec("dashboard");
    const spawned = recorder();

    await run([...ARGS(), "--page=dashboard", "--skip-abstract-ai"], { spawn: spawned.spawn });

    expect(spawned.stages()).not.toContain("run-hermes-spec-abstractor.mjs");
  });

  it("aborts the page when the spec stage fails", async () => {
    const spawned = recorder({ "extract-page-e2e-spec.mjs": 2 });

    const code = await run([...ARGS(), "--page=dashboard"], { spawn: spawned.spawn });

    expect(code).toBe(2);
    expect(spawned.stages()).toEqual(["extract-page-e2e-spec.mjs"]);
  });
});

/**
 * nightly knows the build, `judge` knows the account. So nightly only says that
 * staging still runs the build of the last verdict, and `judge` keeps that
 * verdict or gives a new one.
 */
describe("deploy gate", () => {
  type Judge = { exit: number; status?: string };
  type Review = Judge & { unchecked?: string[] };
  let runs: number;

  beforeEach(() => {
    runs = 0;
    configFile(`export default {
      staging: { versionUrl: "https://staging.test/version" },
      pages: { dashboard: { targetPath: "/dashboard" } },
    };`);
    writeSpec("dashboard");
    writeSpecDoc("dashboard", "Then: the badge says Pro");
  });

  const versionFetch = (buildId: string): typeof fetch => async () => new Response(JSON.stringify({ buildId }));

  function writeVerdict(status: string) {
    writeJudgment("dashboard", { runId: `run-${runs}`, status, checks: [] });
  }

  /** What `judge` leaves behind, whoever started it. */
  function judgeOnce(status: string) {
    runs += 1;
    writeVerdict(status);
  }

  function writeReview({ status, unchecked = [] }: Review) {
    if (status) writeVerdict(status);
    writeFileSync(
      join(outputDir("dashboard"), "dashboard-hermes-judge-review.json"),
      JSON.stringify({ artifactKind: "review", reviewedRunId: `run-${runs}`, unchecked }),
    );
  }

  const KEPT = "kept";

  /**
   * One nightly run. Its judge writes a judgment, breaks before a verdict, or
   * keeps the last one; its review may leave another status in the judgment.
   */
  async function night(
    fetchImpl: typeof fetch,
    { judge = { exit: 0, status: "pass" }, review = { exit: 0 }, args = [] }: { judge?: Judge | typeof KEPT; review?: Review; args?: string[] } = {},
  ) {
    resetProjectConfigForTests();
    const stages: string[] = [];
    let mayKeep = false;
    const code = await run([...ARGS(), "--page=dashboard", ...args], {
      fetch: fetchImpl,
      spawn: (script: string, stageArgs: string[]) => {
        stages.push(script);
        if (script === "run-hermes-judge-review.mjs") {
          if (review.exit <= 1) writeReview(review);
          return review.exit;
        }
        if (script !== "run-hermes-page-judge.mjs") return 0;
        mayKeep = stageArgs.includes("--reuse-pass");
        if (judge === KEPT) return 0;
        if (judge.status) judgeOnce(judge.status);
        return judge.exit;
      },
    });
    return { code, mayKeep, reviewed: stages.includes("run-hermes-judge-review.mjs") };
  }

  const deployEvents = () =>
    readLedger(join(outputDir("dashboard"), "dashboard-qa-runs.jsonl"), { io: ledgerIo }).filter(event => event.kind === "deploy");

  it("lets the judge keep its verdict for as long as staging runs the build it judged, and reviews it once", async () => {
    expect(await night(versionFetch("build-42"))).toEqual({ code: 0, mayKeep: false, reviewed: true });

    for (let nights = 0; nights < 2; nights += 1) {
      expect(await night(versionFetch("build-42"), { judge: KEPT })).toEqual({ code: 0, mayKeep: true, reviewed: false });
    }
    expect(deployEvents().map(({ runId, judgeSkipped }) => [runId, judgeSkipped])).toEqual([["run-1", false], ["run-1", true], ["run-1", true]]);
  });

  it("reviews a new verdict on that same build, and goes on from there", async () => {
    await night(versionFetch("build-42"));

    // Another account, a changed sentence: what the judge found is its own affair.
    expect(await night(versionFetch("build-42"))).toEqual({ code: 0, mayKeep: true, reviewed: true });
    expect(deployEvents().at(-1)).toMatchObject({ runId: "run-2", judgeSkipped: false });
    expect((await night(versionFetch("build-42"), { judge: KEPT })).reviewed).toBe(false);
  });

  it.each<[string, typeof fetch, string[]]>([
    ["on a new build", versionFetch("build-43"), []],
    ["on --force-judge", versionFetch("build-42"), ["--force-judge"]],
    ["when the endpoint is down", async () => { throw new Error("ECONNREFUSED"); }, []],
  ])("wants a new verdict %s", async (_case, fetchImpl, args) => {
    await night(versionFetch("build-42"));

    expect((await night(fetchImpl, { args })).mayKeep).toBe(false);
  });

  it.each<[string, Judge, boolean]>([
    ["broke before a verdict", { exit: 3 }, false],
    ["failed the page", { exit: 1, status: "fail" }, true],
    ["passed", { exit: 0, status: "pass" }, true],
  ])("reads build 43 the next night by how the judge of the first night ended: it %s", async (_case, judge, mayKeep) => {
    // The pass of an earlier build, which a judge that breaks leaves in place.
    await night(versionFetch("build-42"));
    await night(versionFetch("build-43"), { judge });

    expect((await night(versionFetch("build-43"))).mayKeep).toBe(mayKeep);
  });

  it.each<[string, Review, boolean]>([
    ["had its say", { exit: 0 }, true],
    ["took the pass back", { exit: 1, status: "manual_review" }, true],
    ["broke before it had an opinion", { exit: 4 }, false],
    ["left an answer without a second look", { exit: 0, unchecked: ["a"] }, false],
  ])("reads a build by how the review of its verdict ended: it %s", async (_case, review, mayKeep) => {
    await night(versionFetch("build-42"), { review });

    expect((await night(versionFetch("build-42"))).mayKeep).toBe(mayKeep);
  });

  it("reviews a pass that the judge keeps when no review ever looked at it, until one did", async () => {
    const keepsIt = { judge: KEPT } as const;
    const withoutReview = ["--review-on=fail"];
    await night(versionFetch("build-42"), { args: withoutReview });

    expect(await night(versionFetch("build-42"), { ...keepsIt, args: withoutReview })).toEqual({ code: 0, mayKeep: true, reviewed: false });
    expect(await night(versionFetch("build-42"), { ...keepsIt, review: { exit: 4 } })).toEqual({ code: 4, mayKeep: true, reviewed: true });
    expect(await night(versionFetch("build-42"), keepsIt)).toEqual({ code: 0, mayKeep: true, reviewed: true });
    expect(await night(versionFetch("build-42"), keepsIt)).toEqual({ code: 0, mayKeep: true, reviewed: false });
  });

  it("takes a judge that left no new judgment, as in a dry run, for no verdict on the build", async () => {
    await night(versionFetch("build-42"));
    await night(versionFetch("build-43"), { judge: KEPT });

    expect((await night(versionFetch("build-43"))).mayKeep).toBe(false);
  });

  it("wants a new verdict after somebody's own run, which may have judged another target", async () => {
    await night(versionFetch("build-43"));
    judgeOnce("pass");

    expect((await night(versionFetch("build-43"))).mayKeep).toBe(false);
  });

  it("reads the build id out of common version payload shapes", () => {
    expect(extractBuildId('{"buildId":"a1"}')).toBe("a1");
    expect(extractBuildId('{"version":"1.2.3"}')).toBe("1.2.3");
    expect(extractBuildId("  deadbeef  ")).toBe("deadbeef");
    expect(extractBuildId('{"unrelated":{"nested":1}}')).toBe(null);
    expect(extractBuildId("")).toBe(null);
  });
});

describe("multi-page runs", () => {
  it("iterates every configured page under --all and keeps the worst exit code", async () => {
    writeSpec("dashboard");
    writeSpec("pricing");
    const spawned = recorder({ "run-hermes-page-judge.mjs": 1 });

    const code = await run([...ARGS(), "--all"], { spawn: spawned.spawn });

    const judged = spawned.calls.filter(
      call => call.script === "run-hermes-page-judge.mjs"
    );
    expect(judged.map(call => call.args[0])).toEqual([
      "--page=dashboard",
      "--page=pricing",
    ]);
    expect(code).toBe(1);
  });

  it("exits with the environment failure even when a later stage fails too", async () => {
    writeSpec("dashboard");
    writeSpec("pricing");
    // dashboard hits an environment failure; pricing only fails its verdict.
    const spawn = (script: string, args: string[]) => {
      if (script === "run-hermes-page-judge.mjs") {
        return args.includes("--page=dashboard") ? 3 : 1;
      }
      return 0;
    };

    const code = await run([...ARGS(), "--pages=dashboard,pricing"], { spawn });

    expect(code).toBe(3);
  });

  it("rejects --pages= with no pages and --page= missing entirely", async () => {
    await expect(run([...ARGS(), "--pages="], { spawn: recorder().spawn })).rejects.toThrow(
      /listed no pages/
    );
    await expect(run(ARGS(), { spawn: recorder().spawn })).rejects.toThrow(
      /Missing --page=/
    );
  });
});

describe("--help", () => {
  it("prints its own help without running a stage", async () => {
    const spawned = recorder();
    expect(await run(["--help"], { spawn: spawned.spawn })).toBe(0);
    expect(spawned.calls).toHaveLength(0);
  });
});
