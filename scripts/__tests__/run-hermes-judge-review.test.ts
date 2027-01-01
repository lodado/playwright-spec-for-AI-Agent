import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runAgentMock } = vi.hoisted(() => ({ runAgentMock: vi.fn() }));

vi.mock("../ai-agent-adapter.mjs", () => ({
  prepareAdapter: vi.fn(async () => ({ name: "fixture" })),
  runAgent: runAgentMock,
  runAgentAsync: runAgentMock,
}));

import { prepareAdapter } from "../ai-agent-adapter.mjs";
import { resetProjectConfigForTests } from "../hermes-qa-project-config.mjs";
import { LIVE_QUESTION, PLAN_READING, RESULT_RULES } from "../judge-rules.mjs";
import { writeJudgmentArtifacts } from "../judgment-artifacts.mjs";
import { REVIEW_CRITERIA } from "../normalize-judge-review.mjs";
import { artifactPaths, ensureProjectConfig } from "../page-qa-paths.mjs";
import { appendRunEvent, readLedger } from "../qa-run-ledger.mjs";
import { buildJudgeReviewHermesQuery, readCaptures, readRecordedSpecHash, run } from "../run-hermes-judge-review.mjs";
import { ledgerIo } from "./test-node-io.mjs";

const SPEC_HASH = `sha256:${"a".repeat(64)}`;
const OTHER_HASH = `sha256:${"d".repeat(64)}`;

let outputDir: string;
let argv: string[];

function judgment(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    artifactKind: "judgment",
    runId: "run-abc12345",
    page: "dashboard",
    status: "fail",
    specHash: SPEC_HASH,
    summary: "Invoice label mismatch.",
    checks: [
      {
        item: "shows invoice template",
        result: "fail",
        detail: 'Title read "Invoice" at /billing.',
        cause: "PRODUCT_DEFECT",
        evidenceRefs: [join(outputDir, "judge-1.yaml")],
      },
    ],
    coverage: { planned: 1, addressed: 1, missing: [] },
    evidence: ["Plan: Basic"],
    runnerEvidence: {
      tracePath: "evidence/trace.zip",
      harPath: null,
      videoPath: null,
      screenshots: [],
      ariaSnapshots: [join(outputDir, "evidence", "judge-1.yaml")],
      violations: [],
    },
    ...overrides,
  };
}

function agentPayload(query: string, verdicts: Record<string, string> = {}) {
  const packetSha256 = query.match(/sha256:[0-9a-f]{64}/)![0];
  return {
    packetSha256,
    overallReview: "approved",
    summary: "Judgment holds up.",
    criteria: REVIEW_CRITERIA.map(criterion => ({
      id: criterion.id,
      verdict: verdicts[criterion.id] ?? "pass",
      detail: `${criterion.id} ok`,
      affectedChecks: [],
      citations: [join(outputDir, "judge-1.yaml")],
    })),
    recommendations: [],
    source: "fixture",
    agentMeta: { adapter: "fixture", model: null, durationMs: 3 },
  };
}

function writeArtifacts({
  judgePlan = null as string | null,
  specLive = null as string | null,
  decision = judgment(),
} = {}) {
  writeFileSync(
    join(outputDir, "dashboard-hermes-judgment.json"),
    JSON.stringify(decision, null, 2),
  );
  if (judgePlan !== null) {
    writeFileSync(join(outputDir, "dashboard-qa-judge-plan.md"), judgePlan);
  }
  if (specLive !== null) {
    writeFileSync(join(outputDir, "dashboard-qa-spec-live.md"), specLive);
  }
}

beforeEach(() => {
  resetProjectConfigForTests();
  runAgentMock.mockReset();
  outputDir = mkdtempSync(join(tmpdir(), "qa-review-"));
  mkdirSync(join(outputDir, "evidence"));
  writeFileSync(join(outputDir, "evidence", "judge-1.yaml"), '- heading "Invoice"\n');
  argv = ["--page=dashboard", `--project-root=${outputDir}`, `--output-dir=${outputDir}`];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  resetProjectConfigForTests();
  vi.restoreAllMocks();
});

function readReview() {
  return JSON.parse(
    readFileSync(join(outputDir, "dashboard-hermes-judge-review.json"), "utf8"),
  );
}

function readPacket() {
  return readFileSync(
    join(outputDir, "dashboard-hermes-judge-review-packet.md"),
    "utf8",
  );
}

describe("readRecordedSpecHash", () => {
  it("reads the spec hash the judge stamped into its plan", () => {
    expect(readRecordedSpecHash(`- **Spec hash:** \`${SPEC_HASH}\``)).toBe(SPEC_HASH);
    expect(readRecordedSpecHash(`<!-- specHash: ${SPEC_HASH} -->`)).toBe(SPEC_HASH);
    expect(readRecordedSpecHash("# plan with no hash")).toBeNull();
  });
});

describe("review evidence contract", () => {
  it("tells the reviewer that model prose cannot satisfy the runner-owned evidence floor", () => {
    const query = buildJudgeReviewHermesQuery({
      packetText: "judgment detail: the model says it saw the correct state",
      packetSha256: SPEC_HASH,
    });

    expect(query).toContain("Runner-owned evidence is the authority");
    expect(query).toContain("not evidence by itself");
    expect(query).toContain("never promote a pass from prose alone");
  });
});

describe("review stage wiring", () => {
  it("reviews the judge plan, not the current spec-live plan", async () => {
    writeArtifacts({
      judgePlan: `- **Spec hash:** \`${SPEC_HASH}\`\n\n### 1. plan the judge used`,
      specLive: "### 1. plan rewritten after the run",
    });
    runAgentMock.mockImplementation((query: string) => agentPayload(query));

    await run(argv);

    const packet = readPacket();
    expect(packet).toContain("plan the judge used");
    expect(packet).not.toContain("plan rewritten after the run");
    expect(readReview().planSource).toBe("judge-plan");
  });

  it("falls back to spec-live and says so when the judge plan is missing", async () => {
    writeArtifacts({ specLive: "### 1. only plan on disk" });
    runAgentMock.mockImplementation((query: string) => agentPayload(query));

    await run(argv);

    expect(readReview().planSource).toBe("spec-live-fallback");
    expect(readPacket()).toContain("only plan on disk");
  });

  it("refuses to review across a spec revision", async () => {
    writeArtifacts({
      judgePlan: `- **Spec hash:** \`${OTHER_HASH}\`\n\n### 1. older plan`,
    });

    await expect(run(argv)).rejects.toThrow(/stale/);
    expect(runAgentMock).not.toHaveBeenCalled();
  });

  it("writes the packet, the review artifact, and a ledger event", async () => {
    writeArtifacts({ judgePlan: `- **Spec hash:** \`${SPEC_HASH}\`\n\n### 1. plan` });
    runAgentMock.mockImplementation((query: string) => agentPayload(query));

    const exitCode = await run(argv);
    const review = readReview();

    expect(exitCode).toBeUndefined();
    expect(review.artifactKind).toBe("review");
    expect(review.reviewedRunId).toBe("run-abc12345");
    expect(review.packetSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(review.reviewedAt).toMatch(/^\d{4}-/);
    expect(review.agentMeta).toEqual({ adapter: "fixture", model: null, durationMs: 3 });
    expect(review.samples).toBe(1);
    expect(readPacket()).toContain(review.packetSha256);
    expect(runAgentMock.mock.calls[0][0]).toContain('- heading "Invoice"');
    expect(runAgentMock.mock.calls[0][0]).not.toContain("TOPSECRET");

    const events = readLedger(join(outputDir, "dashboard-qa-runs.jsonl"), { io: ledgerIo });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ kind: "review-start", page: "dashboard", runId: "run-abc12345" });
    expect(events[1]).toMatchObject({
      kind: "review",
      page: "dashboard",
      runId: "run-abc12345",
      overallReview: "approved",
    });
  });

  it("exits 1 on a flagged review", async () => {
    writeArtifacts({ judgePlan: "### 1. plan" });
    runAgentMock.mockImplementation((query: string) =>
      agentPayload(query, { "cause-correct": "fail" }),
    );

    await expect(run(argv)).resolves.toBe(1);
    expect(readReview().overallReview).toBe("flagged");
  });

  it("rejects a review that answers about a different packet", async () => {
    writeArtifacts({ judgePlan: "### 1. plan" });
    runAgentMock.mockImplementation((query: string) => ({
      ...agentPayload(query),
      packetSha256: OTHER_HASH,
    }));

    await expect(run(argv)).rejects.toThrow(/packetSha256/);
  });

  it("runs a panel of samples and reports disagreement", async () => {
    writeArtifacts({ judgePlan: "### 1. plan" });
    let call = 0;
    runAgentMock.mockImplementation((query: string) => {
      call += 1;
      return agentPayload(query, call === 2 ? { "cause-correct": "fail" } : {});
    });

    await expect(run([...argv, "--samples=3"])).resolves.toBe(1);
    const review = readReview();

    expect(runAgentMock).toHaveBeenCalledTimes(3);
    expect(review.samples).toBe(3);
    expect(review.unstable).toBe(true);
    expect(review.criteria.find((c: any) => c.id === "cause-correct")).toMatchObject({
      verdict: "pass",
      unstable: true,
    });
    expect(readLedger(join(outputDir, "dashboard-qa-runs.jsonl"), { io: ledgerIo }).at(-1).unstable).toBe(true);
    expect(readFileSync(join(outputDir, "dashboard-hermes-judge-review.md"), "utf8")).toContain(
      "## Objections that most reviewers did not share\n\n- cause-correct: cause-correct ok\n",
    );
  });

  it("rejects an out-of-range --samples", async () => {
    writeArtifacts({ judgePlan: "### 1. plan" });
    await expect(run([...argv, "--samples=0"])).rejects.toThrow(/--samples/);
  });

  it("refuses to review a quarantined run", async () => {
    writeArtifacts({ judgePlan: "### 1. plan" });
    writeFileSync(
      join(outputDir, "dashboard-qa-run.invalid"),
      JSON.stringify({ reason: "judge crashed", at: "now" }),
    );

    await expect(run(argv)).rejects.toThrow(/quarantined/);
  });

  it("fails with a usable message when no plan exists at all", async () => {
    writeArtifacts({});
    await expect(run(argv)).rejects.toThrow(/qa-judge-plan\.md/);
  });

  it("keeps the login of the QA account out of the prompt and out of the answer", async () => {
    writeFileSync(join(outputDir, "evidence", "judge-1.yaml"), '- heading "Invoice"\n- text: qa-person@example.com\n');
    writeArtifacts({ judgePlan: "### 1. plan" });
    runAgentMock.mockImplementation((query: string) => agentPayload(query));

    await run([...argv, "--email=qa-person@example.com", "--password=open-sesame"]);

    const [query, , options] = runAgentMock.mock.calls[0];
    expect(query).toContain("- text: [redacted]");
    expect(query).not.toContain("qa-person@example.com");
    expect(options.secrets).toEqual(["qa-person@example.com", "open-sesame"]);
  });

  it("does not tell the reviewer what an earlier review of the run came to", async () => {
    writeArtifacts({ judgePlan: "### 1. plan" });
    appendRunEvent(join(outputDir, "dashboard-qa-runs.jsonl"), { kind: "judge", page: "dashboard", runId: "run-abc12345" }, { io: ledgerIo });
    runAgentMock.mockImplementation((query: string) => agentPayload(query));

    await run(argv);
    await run(argv);

    expect(readPacket()).toContain('"kind":"judge"');
    expect(readPacket()).not.toContain('"kind":"review');
  });

  describe("that does not finish", () => {
    const kinds = () => readLedger(join(outputDir, "dashboard-qa-runs.jsonl"), { io: ledgerIo }).map(({ kind }) => kind);
    const broken = new Error("it broke");

    it.each<[string, () => unknown]>([
      ["the agent breaks", () => runAgentMock.mockRejectedValue(broken)],
      ["the adapter is missing", () => vi.mocked(prepareAdapter).mockRejectedValueOnce(broken)],
      ["the plan is gone", () => rmSync(join(outputDir, "dashboard-qa-judge-plan.md"))],
    ])("leaves on record that it began when %s, so nobody takes the pass for a doubted one", async (_case, arrange) => {
      writeArtifacts({ judgePlan: "### 1. plan" });
      arrange();

      await expect(run(argv)).rejects.toThrow();
      expect(kinds()).toEqual(["review-start"]);
    });

    it("records nothing when it was called the wrong way, so that the review before it stands", async () => {
      writeArtifacts({ judgePlan: "### 1. plan" });

      await expect(run([...argv, "--samples=0"])).rejects.toThrow();
      expect(kinds()).toEqual([]);
    });

    it("records nothing in a dry run", async () => {
      writeArtifacts({ judgePlan: "### 1. plan" });

      await run([...argv, "--dry-run"]);

      expect(kinds()).toEqual([]);
      expect(runAgentMock).not.toHaveBeenCalled();
    });
  });
});

// A capture that an answer rests on goes in whole when one prompt holds it. Cut
// off, it may lack the very line that proves the answer wrong.
describe("a review of captures that do not fit into one prompt", () => {
  const checks = ["one", "two"].map(name => ({
    checkId: `chk_${name}`, item: `shows page ${name}`, result: "pass", cause: "NONE", detail: `The page says "page ${name}".`,
  }));
  const captureOf = (index: number) => join(outputDir, "evidence", `page-${index + 1}.yaml`);

  function judgedOnLongPages(length = 60_000) {
    checks.forEach(({ detail }, index) => writeFileSync(captureOf(index), `- text: ${"x".repeat(length)}\n- text: ${detail.split('"')[1]}\n`));
    writeArtifacts({
      judgePlan: "### 1. plan",
      decision: judgment({
        status: "pass",
        checks: checks.map((check, index) => ({ ...check, evidenceRefs: [captureOf(index)] })),
        coverage: { planned: 2, addressed: 2, missing: [] },
        runnerEvidence: { ariaSnapshots: checks.map((_check, index) => captureOf(index)) },
      }),
    });
  }

  /** The reviewer finds what only the end of the second page shows. */
  const doubtsTheSecond = (query: string) => ({
    ...agentPayload(query),
    summary: query.includes("page two") ? "Two is wrong." : "One is right.",
    secondLook: checks.map(({ checkId }) => ({ checkId, against: "NaN", result: checkId === "chk_two" && query.includes("- text: page two") ? "fail" : "pass" })),
  });
  const text = (name: string) => readFileSync(join(outputDir, `dashboard-hermes-${name}`), "utf8");
  const aboutCuts = () => readReview().warnings.filter((warning: string) => warning.startsWith("Too long for one prompt"));

  it("looks at every pass with its whole capture, one prompt after another", async () => {
    judgedOnLongPages();
    runAgentMock.mockImplementation(doubtsTheSecond);

    await expect(run(argv)).resolves.toBe(1);

    expect(runAgentMock).toHaveBeenCalledTimes(2);
    expect(readReview()).toMatchObject({ overallReview: "flagged", parts: 2, unchecked: [], doubts: [{ checkId: "chk_two" }] });
    expect(JSON.parse(text("judgment.json"))).toMatchObject({ status: "manual_review", checks: [{ result: "pass" }, { result: "manual_review" }] });
    expect(aboutCuts()).toEqual([]);
  });

  it("looks at a pass whose capture alone is too long as well, around what it quotes, and says so", async () => {
    judgedOnLongPages(150_000);
    runAgentMock.mockImplementation(doubtsTheSecond);

    await expect(run(argv)).resolves.toBe(1);

    expect(readReview()).toMatchObject({ unchecked: [], doubts: [{ checkId: "chk_two" }] });
    expect(aboutCuts()).toEqual([0, 1].map(index => expect.stringMatching(new RegExp(`quotes: ${captureOf(index)}$`))));
    expect(text("judge-review.md")).toContain(aboutCuts()[0]);
  });

  it("keeps the packet, the prompt and the answer of each part", async () => {
    judgedOnLongPages();
    runAgentMock.mockImplementation(doubtsTheSecond);

    await run([...argv, "--samples=2"]);

    expect(readPacket()).toContain("- Part: 1 of 2.");
    expect(text("judge-review-packet-part2.md")).toContain("- Part: 2 of 2.");
    expect(runAgentMock.mock.calls.map(([, , { paths }]) => [paths.hermesReviewQuery, paths.hermesReviewRawOutput].map(path => path.split("judge-review-")[1]))).toEqual([
      ["query.txt", "raw-output-sample1.txt"],
      ["query.txt", "raw-output-sample2.txt"],
      ["query-part2.txt", "raw-output-part2-sample1.txt"],
      ["query-part2.txt", "raw-output-part2-sample2.txt"],
    ]);

    writeArtifacts({ judgePlan: "### 1. plan" });
    await run(argv);
    expect(existsSync(join(outputDir, "dashboard-hermes-judge-review-packet-part2.md"))).toBe(false);
  });
});

describe("a review of a run that passed", () => {
  const CHECK = { checkId: "chk_a", item: "shows invoice template" };
  const AGAINST = 'The page says "Invoice" and shows no template.';

  /** Everything the judge leaves behind for a run that passed. */
  async function judgedAsPass() {
    const snapshot = join(outputDir, "evidence", "judge-1.yaml");
    const decision = judgment({
      status: "pass",
      cause: "NONE",
      judgedAt: "2027-01-01T00:00:00.000Z",
      summary: "The template is there.",
      checks: [{ ...CHECK, result: "pass", cause: "NONE", detail: 'Title read "Invoice".', evidenceRefs: [snapshot] }],
    });
    writeArtifacts({ judgePlan: "### 1. plan" });
    await ensureProjectConfig(argv);
    writeJudgmentArtifacts({ paths: artifactPaths("dashboard"), page: "dashboard", judgment: decision, plannedChecks: [CHECK] });
  }

  const textOf = (name: string) => readFileSync(join(outputDir, `dashboard-${name}`), "utf8");
  const jsonOf = (name: string) => JSON.parse(textOf(name));
  const DECIDING = ["hermes-judgment.json", "hermes-judgment.md", "qa-evidence-manifest.json", "qa-report.ctrf.json", "qa-verdict-history.json"];
  const reviewEvent = () => readLedger(join(outputDir, "dashboard-qa-runs.jsonl"), { io: ledgerIo }).find(event => event.kind === "review");

  function answering(result: string) {
    runAgentMock.mockImplementation((query: string) => ({ ...agentPayload(query), secondLook: [{ ...CHECK, against: AGAINST, result }] }));
  }

  it("leaves no file that still says pass once it doubts the pass", async () => {
    await judgedAsPass();
    answering("fail");

    await expect(run(argv)).resolves.toBe(1);

    expect(jsonOf("hermes-judgment.json")).toMatchObject({
      runId: "run-abc12345",
      status: "manual_review",
      checks: [{ ...CHECK, result: "manual_review", demotedFrom: "pass" }],
    });
    expect(textOf("hermes-judgment.md")).toContain("- Status: **manual_review**");
    expect(jsonOf("qa-evidence-manifest.json").items).toEqual([
      expect.objectContaining({ ...CHECK, planned: true, addressed: true, result: "manual_review" }),
    ]);
    expect(jsonOf("qa-report.ctrf.json").results.tests.map((test: { status: string }) => test.status)).toEqual(["other"]);
    expect(jsonOf("qa-verdict-history.json").runs.map((entry: { status: string }) => entry.status)).toEqual(["manual_review"]);
  });

  it("records what the judge had said, what is left of it and why", async () => {
    await judgedAsPass();
    answering("fail");

    await run(argv);

    expect(readReview()).toMatchObject({
      overallReview: "flagged",
      doubts: [{ ...CHECK, currentResult: "pass", suggestedResult: "fail", reason: AGAINST }],
      reviewedJudgment: { status: "pass", checks: [{ result: "pass" }] },
    });
    expect(textOf("hermes-judge-review.md")).toContain("- **Status after this review:** manual_review (the judge said pass)");
    expect(textOf("hermes-judge-review.md")).toContain(`| shows invoice template [chk_a] | pass → fail | ${AGAINST} |`);
    expect(reviewEvent()).toMatchObject({ overallReview: "flagged", status: "manual_review" });
  });

  /** What happens in the folder while the reviewer thinks. */
  function meanwhile(event: () => void) {
    runAgentMock.mockImplementation((query: string) => {
      event();
      return { ...agentPayload(query), secondLook: [{ ...CHECK, against: AGAINST, result: "fail" }] };
    });
  }

  it.each<[string, () => void, RegExp]>([
    ["another run was judged", () => {
      const newer = { ...jsonOf("hermes-judgment.json"), runId: "run-newer000", summary: "Judged later." };
      writeFileSync(join(outputDir, "dashboard-hermes-judgment.json"), JSON.stringify(newer));
    }, /run-newer000/],
    ["another run was quarantined", () => {
      writeFileSync(join(outputDir, "dashboard-qa-run.invalid"), JSON.stringify({ reason: "judge crashed", at: "now" }));
    }, /quarantined/],
  ])("writes nothing when %s in the meantime", async (_case, event, message) => {
    await judgedAsPass();
    const [, ...others] = DECIDING.map(textOf);
    meanwhile(event);

    await expect(run(argv)).rejects.toThrow(message);

    expect(jsonOf("hermes-judgment.json").status).toBe("pass");
    expect(DECIDING.slice(1).map(textOf)).toEqual(others);
    expect(existsSync(join(outputDir, "dashboard-hermes-judge-review.json"))).toBe(false);
    expect(reviewEvent()).toBeUndefined();
  });

  it("keeps what another review of the same run took back in the meantime", async () => {
    await judgedAsPass();
    meanwhile(() => {
      const judged = jsonOf("hermes-judgment.json");
      writeFileSync(join(outputDir, "dashboard-hermes-judgment.json"), JSON.stringify({ ...judged, summary: "Another reviewer was here." }));
    });

    await run(argv);

    expect(jsonOf("hermes-judgment.json").summary).toContain("Another reviewer was here.\n\nThe review took back 1 answer");
  });

  it("is repaired by the next review when it broke while it wrote the files", async () => {
    await judgedAsPass();
    answering("fail");
    const report = join(outputDir, "dashboard-hermes-judgment.md");
    rmSync(report);
    mkdirSync(report);

    await expect(run(argv)).rejects.toThrow();
    rmSync(report, { recursive: true });
    await expect(run(argv)).resolves.toBe(1);

    expect(jsonOf("hermes-judgment.json").status).toBe("manual_review");
    expect(textOf("hermes-judgment.md")).toContain("- Status: **manual_review**");
    expect(jsonOf("qa-evidence-manifest.json").items[0].result).toBe("manual_review");
  });

  it("leaves the manifest of another run alone", async () => {
    await judgedAsPass();
    const other = { ...jsonOf("qa-evidence-manifest.json"), runId: "run-other" };
    writeFileSync(join(outputDir, "dashboard-qa-evidence-manifest.json"), JSON.stringify(other));
    answering("fail");

    await run(argv);

    expect(jsonOf("qa-evidence-manifest.json")).toEqual(other);
    expect(jsonOf("hermes-judgment.json").status).toBe("manual_review");
  });

  it("touches none of the judge's files when it finds nothing against the pass", async () => {
    await judgedAsPass();
    const before = DECIDING.map(textOf);
    answering("pass");

    await expect(run(argv)).resolves.toBeUndefined();

    expect(DECIDING.map(textOf)).toEqual(before);
    expect(readReview()).toMatchObject({ overallReview: "approved", doubts: [], unchecked: [] });
    expect(reviewEvent()).toMatchObject({ overallReview: "approved", status: "pass" });
  });

  it("keeps the pass next to a remark that speaks against no answer", async () => {
    await judgedAsPass();
    const before = DECIDING.map(textOf);
    runAgentMock.mockImplementation((query: string) => ({
      ...agentPayload(query, { "evidence-cited": "concern" }),
      secondLook: [{ ...CHECK, against: "nothing", result: "pass" }],
    }));

    await expect(run(argv)).resolves.toBeUndefined();

    expect(DECIDING.map(textOf)).toEqual(before);
    expect(readReview().overallReview).toBe("approved");
    expect(textOf("hermes-judge-review.md")).toContain("| evidence-cited | concern | evidence-cited ok |");
  });

  it.each<[string, (account: string) => object]>([
    ["next to what the tests captured", () => ({})],
    ["in a run that had no test to judge", () => ({ checks: [], runnerEvidence: null, coverage: { planned: 0, addressed: 0, missing: [] } })],
    ["when the record of the run names it as well, as a rented browser's does", account => ({ runnerEvidence: { ariaSnapshots: [account] } })],
  ])("shows the reviewer once the page that the account was read from, %s", async (_case, overrides) => {
    const account = join(outputDir, "evidence", "state-1.yaml");
    writeFileSync(account, '- heading "My plan: Basic"\n');
    const facts = [{ name: "plan", value: "Basic", quotes: ["My plan: Basic"], captures: [account] }];
    writeArtifacts({ judgePlan: "### 1. plan", decision: judgment({ situation: { facts }, ...overrides(account) }) });
    runAgentMock.mockImplementation((query: string) => agentPayload(query));

    await run(argv);

    const packet = readPacket();
    expect(packet.split(`\n- ${account}\n`)).toHaveLength(2);
    expect(packet.split(`#### ${account}\n`)).toHaveLength(2);
    expect(packet).toContain(`#### ${account}\n- Read status: ok\n\`\`\`yaml\n- heading "My plan: Basic"`);
  });

  it("says so when the reviewer never looked at a pass again", async () => {
    await judgedAsPass();
    runAgentMock.mockImplementation((query: string) => ({ ...agentPayload(query), secondLook: [] }));

    await run(argv);

    expect(readReview().unchecked).toEqual([CHECK.item]);
    expect(vi.mocked(console.warn).mock.calls.flat().join("\n")).toContain("1 answer got no second look: shows invoice template");
  });

  it("accepts no answer that forgot the second look, and asks for none where there is nothing to doubt", async () => {
    runAgentMock.mockImplementation((query: string) => agentPayload(query));
    const requiredKeys = () => runAgentMock.mock.calls.at(-1)![2].requiredKeys;

    await judgedAsPass();
    await run(argv);
    expect(requiredKeys()).toEqual(["criteria", "overallReview", "secondLook"]);

    writeArtifacts({ judgePlan: "### 1. plan" });
    await run(argv);
    expect(requiredKeys()).toEqual(["criteria", "overallReview"]);
  });
});

describe("the review prompt", () => {
  const query = buildJudgeReviewHermesQuery({ packetText: "the packet", packetSha256: SPEC_HASH });

  it("gives the reviewer the rules the judge worked by", () => {
    for (const line of [LIVE_QUESTION, PLAN_READING, ...RESULT_RULES]) expect(query).toContain(line);
  });

  it("asks for the tests that were wrongly left out, and for no names", () => {
    expect(query).toContain("Nobody looked at the tests in `situation.leftOut` at all");
    expect(query).toContain("Keep names of people and email addresses out of your whole answer");
  });

  it("asks for what speaks against an answer first, and for the overall opinion last", () => {
    const order = ['"secondLook"', '"against"', '"criteria"', '"recommendations"', '"overallReview"', '"summary"'].map(field => query.lastIndexOf(field));

    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("readCaptures", () => {
  const inside = (name: string) => join(outputDir, "evidence", name);
  const read = (paths: string[], secrets: string[] = []) => readCaptures(paths, { evidenceDir: join(outputDir, "evidence"), secrets });

  it("reads each snapshot whole, without the secrets in it", () => {
    const secret = "A_SECRET_VALUE";
    writeFileSync(inside("page.yaml"), `${"x".repeat(200_000)}${secret}\n`);

    expect(read([inside("page.yaml")], [secret])).toEqual([
      { path: inside("page.yaml"), status: "ok", text: `${"x".repeat(200_000)}[redacted]\n` },
    ]);
  });

  it("says of each other file why the reviewer does not get it", () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "review-outside-"));
    try {
      const outside = join(elsewhere, "secret.yaml");
      writeFileSync(outside, "name: outside");
      symlinkSync(outside, inside("escape.yaml"));
      const paths = [outside, inside("escape.yaml"), inside("shot.png"), inside("missing.yaml")];

      expect(read(paths)).toEqual([
        { path: outside, status: "omitted: outside evidence directory" },
        { path: inside("escape.yaml"), status: "omitted: outside evidence directory" },
        { path: inside("shot.png"), status: "omitted: unsupported text extension" },
        { path: inside("missing.yaml"), status: "unreadable: ENOENT" },
      ]);
      expect(readCaptures([], { evidenceDir: join(outputDir, "gone"), secrets: [] })).toEqual([
        { path: join(outputDir, "gone"), status: "unavailable: ENOENT" },
      ]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
