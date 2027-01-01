import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetProjectConfigForTests } from "../hermes-qa-project-config.mjs";
import { normalizeAbstractAiResult, normalizeDocumentHeads, parseSections, plannedLiveTests } from "../normalize-abstracted-spec.mjs";
import {
  ABSTRACT_PROMPT_REV,
  run as runAbstractAi,
} from "../run-hermes-spec-abstractor.mjs";

const baseSpec = {
  abstraction: { rulesVersion: "1.0.0", stage: "rules" },
  scenarios: [
    {
      scenarioId: "ACTIVE",
      tests: [
        {
          checkId: "t1",
          title: "shows score",
          livePolicyAnnotation: "safe-interaction",
        },
      ],
    },
  ],
};

function plan(...lines: string[]) {
  return lines.join("\n");
}

const validPlan = plan(
  "### ACTIVE — shows score",
  "Given: the user is signed in",
  "When: the dashboard finishes loading",
  "Then: a numeric score is displayed",
  "Never: the score area renders an error state or stays empty",
);

describe("normalizeAbstractAiResult", () => {
  it.each(["skip", "SKIPPED", "**skip**", "skip."])("rejects an executable upload rewritten as %s", then => {
    const spec = {
      ...baseSpec,
      scenarios: [{ scenarioId: "ACTIVE", tests: [{
        ...baseSpec.scenarios[0].tests[0],
        liveRunPolicy: "executable-interaction",
        fixtures: { upload: "qa/fixtures/upload.png" },
      }] }],
    };
    expect(() => normalizeAbstractAiResult(spec, {
      livePlan: validPlan.replace("Then: a numeric score is displayed", `Then: ${then}`),
    })).toThrow(/executable test.*skip/i);
  });

  it("accepts a plan that covers every test with a Never clause", () => {
    const result = normalizeAbstractAiResult(baseSpec, { livePlan: validPlan });

    expect(result.ok).toBe(true);
    expect(result.livePlan).toBe(validPlan);
    expect(result.spec.scenarios).toEqual(baseSpec.scenarios);
    expect(result.spec.abstraction.stage).toBe("rules+ai-gwt");
    expect(result.audit.coverage).toEqual({
      planned: 1,
      addressed: 1,
      missing: [],
    });
    expect(result.audit.repairs).toEqual([]);
  });

  it("plans the same title once per scenario without calling it a duplicate", () => {
    // Real shape: one page, several account states, the same check in each.
    const sharedTitleSpec = {
      ...baseSpec,
      scenarios: ["ACTIVE", "INACTIVE", "CANCEL_PENDING"].map(scenarioId => ({
        scenarioId,
        tests: [
          {
            checkId: `${scenarioId}-t1`,
            title: "구독 이력 다이얼로그가 열린다",
            livePolicyAnnotation: "safe-interaction",
          },
        ],
      })),
    };
    const sharedPlan = plan(
      ...["ACTIVE", "INACTIVE", "CANCEL_PENDING"].flatMap(scenarioId => [
        `### ${scenarioId} — 구독 이력 다이얼로그가 열린다`,
        `Given: the account is ${scenarioId}`,
        "When: the history control is used",
        "Then: the dialog opens",
        "Never: the dialog stays closed or renders an error",
        "",
      ]),
    );

    const result = normalizeAbstractAiResult(sharedTitleSpec, {
      livePlan: sharedPlan,
    });

    expect(result.ok).toBe(true);
    expect(result.audit.coverage).toEqual({
      planned: 3,
      addressed: 3,
      missing: [],
    });
  });

  it("succeeds with empty livePlan (rule GWT fallback in markdown render)", () => {
    const result = normalizeAbstractAiResult(baseSpec, { livePlan: "  " });

    expect(result.ok).toBe(true);
    expect(result.livePlan).toBeNull();
    expect(result.spec.abstraction.stage).toBe("rules");
  });

  it("repairs a plan that misses a planned test", () => {
    const twoTests = {
      ...baseSpec,
      scenarios: [
        {
          scenarioId: "ACTIVE",
          tests: [
            ...baseSpec.scenarios[0].tests,
            {
              checkId: "t2",
              title: "shows renewal date",
              livePolicyAnnotation: "safe-interaction",
            },
          ],
        },
      ],
    };

    const result = normalizeAbstractAiResult(twoTests, { livePlan: validPlan });

    expect(result.audit.coverage).toMatchObject({
      planned: 2,
      addressed: 1,
      missing: ["shows renewal date"],
    });
    expect(result.audit.repairs).toEqual([
      {
        kind: "missing-test",
        checkId: "t2",
        title: "shows renewal date",
        detail: "not covered by the agent plan; appended as manual_review",
      },
    ]);
    expect(result.livePlan).toContain("### ACTIVE — shows renewal date");
    expect(result.livePlan).toContain("manual_review");
    expect(result.livePlan).toContain("Never:");
  });

  it("rejects a plan that invents a test title", () => {
    const invented = plan(
      validPlan,
      "",
      "### ACTIVE — deletes the workspace",
      "Given: the user is signed in",
      "When: they press delete",
      "Then: the workspace is gone",
      "Never: the workspace survives",
    );

    expect(() => normalizeAbstractAiResult(baseSpec, { livePlan: invented }))
      .toThrow(/invented scenario not present in the spec: "ACTIVE — deletes the workspace"/);
  });

  it("rejects a scenario with no Never clause", () => {
    const noNever = plan(
      "### ACTIVE — shows score",
      "Given: the user is signed in",
      "When: the dashboard loads",
      "Then: a numeric score is displayed",
    );

    expect(() => normalizeAbstractAiResult(baseSpec, { livePlan: noNever })).toThrow(
      /has no `Never:` clause/,
    );
  });

  it("rejects an empty Given/When/Then section", () => {
    const emptyWhen = plan(
      "### ACTIVE — shows score",
      "Given: the user is signed in",
      "When:",
      "Then: a numeric score is displayed",
      "Never: the score stays empty",
    );

    expect(() => normalizeAbstractAiResult(baseSpec, { livePlan: emptyWhen })).toThrow(
      /empty when section/,
    );
  });

  it("rejects a readonly test whose plan states no `mutations: 0` expectation", () => {
    const readonlySpec = {
      ...baseSpec,
      scenarios: [
        {
          scenarioId: "ACTIVE",
          tests: [
            { checkId: "t1", title: "shows score", livePolicyAnnotation: "readonly" },
          ],
        },
      ],
    };

    expect(() =>
      normalizeAbstractAiResult(readonlySpec, { livePlan: validPlan }),
    ).toThrow(/states no `mutations: 0` expectation/);

    const withMutations = plan(
      validPlan,
      "And: mutations: 0 — nothing is written",
    );
    expect(
      normalizeAbstractAiResult(readonlySpec, { livePlan: withMutations }).ok,
    ).toBe(true);
  });

  it("tolerates bullet and bold markdown around section keywords", () => {
    const formatted = plan(
      "### ACTIVE — shows score",
      "**Given:**",
      "- the user is signed in",
      "**When:**",
      "- the dashboard loads",
      "**Then:**",
      "- a numeric score is displayed",
      "**Never:**",
      "- the score area shows an error state",
    );

    expect(normalizeAbstractAiResult(baseSpec, { livePlan: formatted }).ok).toBe(true);
  });

  it("knows a section that lacks the colon others have, and a sentence that goes on with such a word", () => {
    expect(parseSections([
      "Given a trial runs.",
      "When it ends, nothing is charged.",
      "When: the dashboard loads",
      "Then the score is displayed",
      "when there is one",
      "Never: an error",
    ])).toEqual({
      given: "a trial runs. When it ends, nothing is charged.",
      when: "the dashboard loads",
      then: "the score is displayed when there is one",
      never: "an error",
    });
  });

  it("ties each block to its test when two files plan the same title in one scenario", () => {
    const [scenario] = baseSpec.scenarios;
    const spec = { ...baseSpec, scenarios: ["a.spec.ts", "b.spec.ts"].map(sourceFile => ({ ...scenario, sourceFile })) };
    const result = normalizeAbstractAiResult(spec, {
      livePlan: `${validPlan}\n\n${validPlan.replace("a numeric score", "a letter grade")}`,
    });

    expect(result.audit.coverage).toMatchObject({ planned: 2, addressed: 2, missing: [] });
    expect(new Set(result.blocks.map(block => block.identity)).size).toBe(2);
    expect(result.blocks.map(block => block.body.includes("a letter grade"))).toEqual([false, true]);
  });

  describe("for a title that several scenarios share, where one id is part of another", () => {
    const shared = {
      ...baseSpec,
      scenarios: ["ACTIVE", "INACTIVE"].map(scenarioId => ({ ...baseSpec.scenarios[0], scenarioId, sourceFile: `${scenarioId}.spec.ts` })),
    };
    const blockFor = (heading: string, who: string) => validPlan.replace("ACTIVE — shows score", heading).replace("the user is signed in", who);
    const bodies = (livePlan: string) => {
      const { blocks } = normalizeAbstractAiResult(shared, { livePlan });
      return plannedLiveTests(shared).map(({ identity }) => blocks.find(block => block.identity === identity)!.body);
    };

    it.each(["%s — shows score", "**%s** — shows score", "%s [always-run]: shows score"])("gives each test its own sentences whatever their order, headed %s", heading => {
      const [active, inactive] = ["ACTIVE", "INACTIVE"].map(id => blockFor(heading.replace("%s", id), `the account is ${id}`));
      for (const livePlan of [`${active}\n\n${inactive}`, `${inactive}\n\n${active}`]) {
        expect(bodies(livePlan)).toEqual([expect.stringContaining("the account is ACTIVE\n"), expect.stringContaining("the account is INACTIVE\n")]);
      }
    });

    it("asks again for the test that got none instead of giving it the other one's", () => {
      expect(bodies(blockFor("INACTIVE — shows score", "the account is INACTIVE"))).toEqual([
        expect.stringContaining("this check was never planned"),
        expect.stringContaining("the account is INACTIVE"),
      ]);
    });

    it("rejects a second block for one of them instead of giving it to the other", () => {
      const twice = blockFor("INACTIVE — shows score", "the account is INACTIVE");
      expect(() => normalizeAbstractAiResult(shared, { livePlan: `${twice}\n\n${twice}` })).toThrow(/planned more than once: "INACTIVE — shows score"/);
    });
  });

  it("knows a title by its words, whatever the spaces around them", () => {
    const [scenario] = baseSpec.scenarios;
    const spec = { ...baseSpec, scenarios: [{ ...scenario, tests: [{ ...scenario.tests[0], title: "shows  score " }] }] };
    expect(normalizeAbstractAiResult(spec, { livePlan: validPlan }).audit.coverage).toMatchObject({ addressed: 1, missing: [] });
  });

  it("keeps the blocks of two titles apart when one contains the other", () => {
    const [scenario] = baseSpec.scenarios;
    const spec = { ...baseSpec, scenarios: [{ ...scenario, tests: ["shows score", "shows score and date"].map(title => ({ ...scenario.tests[0], title, checkId: title })) }] };
    const long = validPlan.replace("shows score", "shows score and date");
    expect(() => normalizeAbstractAiResult(spec, { livePlan: `${long}\n\n${long}` })).toThrow(/planned more than once: "ACTIVE — shows score and date"/);
  });

  it("names the command that asks the agent again", () => {
    expect.assertions(1);
    try {
      normalizeAbstractAiResult(baseSpec, { livePlan: "### ACTIVE — deletes the workspace" });
    } catch (error) {
      expect((error as { hint: string }).hint).toContain("`spec-doc`");
    }
  });

  it("prefers the adapter-reported model over the legacy env var", () => {
    const result = normalizeAbstractAiResult(baseSpec, {
      livePlan: validPlan,
      agentMeta: { adapter: "exec", model: "acme-1", durationMs: 12 },
    });

    expect(result.spec.abstraction.aiModel).toBe("acme-1");
  });
});

describe("normalizeDocumentHeads", () => {
  const ask = (documents: unknown) => normalizeDocumentHeads([{ id: "D1" }], { documents }).get("D1");

  it("to be the name and the line the agent wrote, on one line", () => {
    expect(ask([{ id: "D1", name: "basic", readWhen: "  Read when: the account\n is on Basic. " }])).toEqual({
      name: "basic",
      readWhen: "the account is on Basic.",
    });
  });

  // The judge reads such a document always, so a silent agent cannot hide its tests.
  it.each<[string, unknown]>([
    ["no list at all", undefined],
    ["a list that is not one", "basic"],
    ["an entry for another document", [{ id: "D2", name: "basic", readWhen: "x" }]],
    ["an entry that is not an object", [null]],
  ])("to be `always` and marked as missing for %s", (_what, documents) => {
    expect(ask(documents)).toEqual({ name: null, readWhen: "always", placeholder: true });
  });

  it.each(["", "   ", "Read when:", 7, null])("to keep the name but not the line %j", readWhen => {
    expect(ask([{ id: "D1", name: "basic", readWhen }])).toEqual({ name: "basic", readWhen: "always", placeholder: true });
  });
});

describe("abstract-ai stage", () => {
  let root = "";
  let outputDir = "";
  let fixtureDir = "";

  const argv = () => [
    "--page=dashboard",
    `--project-root=${root}`,
    "--output-dir=out/{page}",
    "--spec-dir=e2e/{page}",
  ];

  const docDir = () => join(root, "e2e", "dashboard", "dashboard.qa-spec");
  const docPath = (name = "signed-in") => join(docDir(), `${name}.md`);
  const readDoc = (name?: string) => readFileSync(docPath(name), "utf8");
  /** What the recorded agent answers from now on. */
  const answer = (response: Record<string, unknown>) => writeFileSync(join(fixtureDir, "abstract.json"), JSON.stringify(response));
  const DOCUMENTS = [{ id: "D1", name: "Signed in", readWhen: "a signed-in account" }];
  const withoutLine = (markdown: string) => markdown.replace(/<!-- qa-spec-doc .*\n+Read when: .*\n/, "");
  const printed = () => [console.log, console.warn].flatMap(print => vi.mocked(print).mock.calls.flat()).join("\n");
  const writeTest = (body: string) =>
    writeFileSync(
      join(root, "e2e", "dashboard", "dashboard.spec.ts"),
      `// @qa-scenario: ACTIVE\ntest("shows score", async ({ page }) => {\n  ${body}\n});\n`,
    );
  /** Run the stage and say whether it called the agent. */
  const runStage = async (...flags: string[]) => {
    rmSync(rawOutputPath(), { force: true });
    resetProjectConfigForTests();
    await runAbstractAi([...argv(), ...flags]);
    return existsSync(rawOutputPath());
  };

  const inputSpec = {
    schemaVersion: 1,
    artifactKind: "qa-spec",
    sourceHash: "sha256:spec-sources",
    parserVersion: "1.0.0",
    generatedAt: "2026-01-01T00:00:00.000Z",
    excluded: [],
    unparsedTestCount: 0,
    abstraction: { rulesVersion: "1.0.0", stage: "rules" },
    scenarios: [
      {
        scenarioId: "ACTIVE",
        sourceFile: "dashboard.spec.ts",
        label: "Dashboard",
        tests: [
          {
            checkId: "shows-score",
            title: "shows score",
            stagingMode: "read-only",
            liveRunPolicy: "executable-readonly",
            livePolicyAnnotation: "readonly",
            expectations: [],
          },
        ],
      },
    ],
  };

  beforeEach(() => {
    resetProjectConfigForTests();
    root = mkdtempSync(join(tmpdir(), "qa-abstract-"));
    outputDir = join(root, "out", "dashboard");
    fixtureDir = join(root, "fixtures");
    mkdirSync(outputDir, { recursive: true });
    mkdirSync(fixtureDir, { recursive: true });
    mkdirSync(join(root, "e2e", "dashboard"), { recursive: true });
    writeTest('await expect(page.getByTestId("score")).toBeVisible();');

    writeFileSync(
      join(outputDir, "dashboard-qa-spec.json"),
      JSON.stringify(inputSpec, null, 2),
    );
    answer({
      livePlan: plan(
        "### ACTIVE — shows score",
        "Given: the user is signed in on staging",
        "When: the dashboard finishes loading",
        "Then: a numeric score is displayed",
        "Never: the score area renders an error; mutations: 0",
      ),
      documents: DOCUMENTS,
    });

    process.env.QA_AI_ADAPTER = "fixture";
    process.env.QA_FIXTURE_DIR = fixtureDir;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.QA_AI_ADAPTER;
    delete process.env.QA_FIXTURE_DIR;
    resetProjectConfigForTests();
    rmSync(root, { recursive: true, force: true });
  });

  const read = (file: string) =>
    JSON.parse(readFileSync(join(outputDir, file), "utf8"));

  const rawOutputPath = () =>
    join(outputDir, "dashboard-hermes-abstract-raw-output.txt");

  it("to write the document next to the tests and its copy with the provenance stamps", async () => {
    expect(await runStage()).toBe(true);

    expect(readdirSync(docDir())).toEqual(["signed-in.md"]);
    expect(readDoc()).toContain("\nRead when: a signed-in account\n");
    expect(readDoc()).toContain("### ACTIVE — shows score");
    expect(readDoc()).toContain("Policy: readonly · Source: dashboard.spec.ts");
    expect(readDoc()).toContain("Then: a numeric score is displayed");

    const live = read("dashboard-qa-spec-live.json");
    expect(live.sourceHash).toMatch(/^sha256:/);
    expect(live.promptRev).toBe(ABSTRACT_PROMPT_REV);
    expect(read("dashboard-qa-abstract-audit.json")).toMatchObject({
      reused: false,
      adapter: "fixture",
      coverage: { planned: 1, addressed: 1 },
      documents: { folder: docDir(), lines: ["signed-in"], deleted: [] },
      written: ["shows score"],
    });

    const copy = readFileSync(join(outputDir, "dashboard-qa-spec-live.md"), "utf8");
    expect(copy.startsWith("---\n")).toBe(true);
    expect(copy).toContain(`sourceHash: ${live.sourceHash}`);
    expect(copy).toContain("## signed-in\nRead when: a signed-in account\n");
    expect(copy).toContain("Then: a numeric score is displayed");
    expect(copy).not.toContain("<!-- qa-spec");
  });

  it("to show the agent the line a document has and all of its tests, with the Given of those it does not write", async () => {
    await runStage();
    const [scenario] = inputSpec.scenarios;
    const added = { ...scenario.tests[0], title: "shows plan", checkId: "shows-plan", context: ["Dashboard", "as a Basic account"] };
    writeFileSync(
      join(outputDir, "dashboard-qa-spec.json"),
      JSON.stringify({ ...inputSpec, scenarios: [{ ...scenario, tests: [...scenario.tests, added] }] }),
    );
    answer({ livePlan: "No tests to plan.", documents: DOCUMENTS });
    await runStage();

    const query = readFileSync(join(outputDir, "dashboard-hermes-abstract-query.txt"), "utf8");
    expect(JSON.parse(query.split("## Payload\n")[1]).documents).toEqual([
      { id: "D1", name: null, readWhen: null, tests: [{ title: "ACTIVE — Dashboard > as a Basic account > shows plan" }] },
    ]);

    writeFileSync(docPath(), withoutLine(readDoc()));
    await runStage();
    const next = readFileSync(join(outputDir, "dashboard-hermes-abstract-query.txt"), "utf8");
    expect(JSON.parse(next.split("## Payload\n")[1]).documents[0]).toEqual({
      id: "D1",
      name: "signed-in",
      readWhen: null,
      tests: [{ title: "ACTIVE — shows score", given: "the user is signed in on staging" }],
    });
  });

  it("to read a document always, and ask again next time, when the agent sent no line for it", async () => {
    const { livePlan } = JSON.parse(readFileSync(join(fixtureDir, "abstract.json"), "utf8"));
    answer({ livePlan });
    await runStage();
    expect(readDoc("active")).toContain("\nRead when: always\n");

    answer({ livePlan: "", documents: [{ id: "D1", readWhen: "a signed-in account" }] });
    expect(await runStage()).toBe(true);
    expect(readDoc("active")).toContain("\nRead when: a signed-in account\n");
    expect(await runStage()).toBe(false);
  });

  it("to have only the line written when a person removed it", async () => {
    await runStage();
    const block = (text: string) => text.slice(text.indexOf("### "));
    const before = readDoc();
    writeFileSync(docPath(), withoutLine(before));
    answer({ livePlan: "", documents: [{ id: "D1", name: "other", readWhen: "anyone who is signed in" }] });

    expect(await runStage()).toBe(true);
    expect(readdirSync(docDir())).toEqual(["signed-in.md"]);
    expect(readDoc()).toContain("\nRead when: anyone who is signed in\n");
    expect(block(readDoc())).toBe(block(before));
  });

  it("to delete the file of a document whose last test is gone", async () => {
    const [scenario] = inputSpec.scenarios;
    const free = { ...scenario, scenarioId: "FREE", sourceFile: "free.spec.ts", tests: [{ ...scenario.tests[0], title: "shows the offer", checkId: "shows-offer" }] };
    const specJson = join(outputDir, "dashboard-qa-spec.json");
    writeFileSync(specJson, JSON.stringify({ ...inputSpec, scenarios: [scenario, free] }));
    const { livePlan } = JSON.parse(readFileSync(join(fixtureDir, "abstract.json"), "utf8"));
    answer({
      livePlan: `${livePlan}\n\n${livePlan.replace("ACTIVE — shows score", "FREE — shows the offer")}`,
      documents: [...DOCUMENTS, { id: "D2", name: "free", readWhen: "a Free account" }],
    });
    await runStage();
    expect(readdirSync(docDir())).toEqual(["free.md", "signed-in.md"]);

    writeFileSync(specJson, JSON.stringify(inputSpec));
    expect(await runStage()).toBe(false);
    expect(readdirSync(docDir())).toEqual(["signed-in.md"]);
  });

  it("to make no agent call and change no byte while the tests are unchanged", async () => {
    await runStage();
    const before = readDoc();

    expect(await runStage()).toBe(false);
    expect(readDoc()).toBe(before);
    expect(read("dashboard-qa-abstract-audit.json")).toMatchObject({ reused: true, written: [] });
  });

  it("to keep a person's correction without an agent call, and put it in the copy", async () => {
    await runStage();
    writeFileSync(docPath(), readDoc().replace("a numeric score is displayed", "a score from 0 to 100 is displayed"));

    expect(await runStage()).toBe(false);
    expect(readDoc()).toContain("a score from 0 to 100 is displayed");
    expect(readFileSync(join(outputDir, "dashboard-qa-spec-live.md"), "utf8")).toContain("a score from 0 to 100");
  });

  it("to call the agent again under --force", async () => {
    await runStage();
    expect(await runStage("--force")).toBe(true);
  });

  it("to call the agent again when the test's body changed", async () => {
    await runStage();
    writeTest('await expect(page.getByRole("meter")).toBeVisible();');
    expect(await runStage()).toBe(true);
  });

  it("to stop as usage, with no agent call and no write, when the changed test's block was edited", async () => {
    await runStage();
    const edited = readDoc().replace("a numeric score is displayed", "a score from 0 to 100 is displayed");
    writeFileSync(docPath(), edited);
    writeTest('await expect(page.getByRole("meter")).toBeVisible();');

    await expect(runStage()).rejects.toMatchObject({
      exitCode: 2,
      message: expect.stringContaining("shows score"),
      hint: expect.stringContaining("--on-conflict=keep"),
    });
    expect(existsSync(rawOutputPath())).toBe(false);
    expect(readDoc()).toBe(edited);

    expect(await runStage("--on-conflict=keep")).toBe(false);
    expect(readDoc()).toContain("a score from 0 to 100 is displayed");
    expect(await runStage()).toBe(false);
  });

  describe("for a test that is gone or has another title", () => {
    const retitle = () => {
      const [scenario] = inputSpec.scenarios;
      const tests = [{ ...scenario.tests[0], title: "shows the total", checkId: "shows-the-total" }];
      writeFileSync(join(outputDir, "dashboard-qa-spec.json"), JSON.stringify({ ...inputSpec, scenarios: [{ ...scenario, tests }] }));
      const { livePlan } = JSON.parse(readFileSync(join(fixtureDir, "abstract.json"), "utf8"));
      answer({ livePlan: livePlan.replace("shows score", "shows the total"), documents: [{ id: "D1", readWhen: "anyone who is signed in" }] });
    };

    // Keep has nothing to keep the sentences for, so offering it would lead in a circle.
    it("to stop before edited sentences are lost, saying how to take them along", async () => {
      await runStage();
      writeFileSync(docPath(), readDoc().replace("a numeric score is displayed", "a score from 0 to 100 is displayed"));
      retitle();

      for (const flags of [[], ["--on-conflict=keep"]]) {
        await expect(runStage(...flags)).rejects.toMatchObject({
          exitCode: 2,
          message: expect.stringContaining('"shows score": its test no longer exists'),
          hint: expect.stringMatching(/copy .* delete .* block/s),
        });
      }
      expect(readDoc()).toContain("a score from 0 to 100 is displayed");
    });

    it("to print the `Read when` line that the new one replaced", async () => {
      await runStage();
      retitle();
      await runStage();
      expect(readDoc()).toContain("\nRead when: anyone who is signed in\n");
      expect(printed()).toMatch(/signed-in\.md.*was: a signed-in account/);
    });

    it("to print which file still has an edited line that nobody reads", async () => {
      await runStage();
      writeFileSync(docPath(), readDoc().replace("when: a signed-in account", "when: an account with a score"));
      const [scenario] = inputSpec.scenarios;
      writeFileSync(
        join(outputDir, "dashboard-qa-spec.json"),
        JSON.stringify({ ...inputSpec, scenarios: [{ ...scenario, tests: [{ ...scenario.tests[0], title: "shows plan", checkId: "shows-plan", context: ["Plans"] }] }] }),
      );
      answer({ livePlan: "No tests to plan.", documents: DOCUMENTS });
      await runStage();

      expect(readdirSync(docDir())).toEqual(["signed-in-2.md", "signed-in.md"]);
      expect(printed()).toMatch(/signed-in\.md has no test any more.*`Read when` line/);
    });
  });

  it("to take the blocks along without the agent when the spec file was renamed", async () => {
    await runStage();
    writeFileSync(docPath(), readDoc().replace("a numeric score is displayed", "a score from 0 to 100 is displayed"));
    const spec = JSON.stringify(inputSpec).replaceAll("dashboard.spec.ts", "score.spec.ts");
    writeFileSync(join(outputDir, "dashboard-qa-spec.json"), spec);
    const specDir = join(root, "e2e", "dashboard");
    writeFileSync(join(specDir, "score.spec.ts"), readFileSync(join(specDir, "dashboard.spec.ts")));
    rmSync(join(specDir, "dashboard.spec.ts"));

    expect(await runStage()).toBe(false);

    expect(readdirSync(docDir())).toEqual(["signed-in.md"]);
    expect(readDoc()).toContain("Policy: readonly · Source: score.spec.ts");
    expect(readDoc()).toContain("a score from 0 to 100 is displayed");
    expect(printed()).toContain("1 kept under a new spec file name");
    expect(read("dashboard-qa-abstract-audit.json")).toMatchObject({ reused: true, renamed: ["shows score"] });
  });

  // The agent works for minutes, and the folder is open in somebody's editor.
  it("to write nothing when a document was changed while the agent worked", async () => {
    await runStage();
    const mine = `${readDoc()}\n## Notes\n\nAsk sales first.\n`;
    writeTest('await expect(page.getByRole("meter")).toBeVisible();');
    const agent = join(root, "agent.mjs");
    writeFileSync(agent, `import { readFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(docPath())}, ${JSON.stringify(mine)});
process.stdout.write(readFileSync(${JSON.stringify(join(fixtureDir, "abstract.json"))}, "utf8"));
`);
    vi.stubEnv("QA_AI_ADAPTER", "exec");
    vi.stubEnv("QA_AGENT_CMD", `${JSON.stringify(process.execPath)} ${JSON.stringify(agent)}`);

    await expect(runStage()).rejects.toMatchObject({ exitCode: 2, message: expect.stringContaining("signed-in.md") });
    expect(readDoc()).toBe(mine);

    vi.unstubAllEnvs();
    expect(await runStage()).toBe(true);
    expect(readDoc()).toContain("Ask sales first.");
  });

  it("to refuse an unknown --on-conflict value as usage", async () => {
    await expect(runStage("--on-conflict=mine")).rejects.toMatchObject({ exitCode: 2 });
  });

  it("to ask only for the test that has no block, and again next time when none came back", async () => {
    await runStage();
    const kept = readDoc();
    const added = {
      checkId: "shows-plan",
      title: "shows plan",
      stagingMode: "read-only",
      liveRunPolicy: "executable-readonly",
      livePolicyAnnotation: "readonly",
      expectations: [],
    };
    const [scenario] = inputSpec.scenarios;
    writeFileSync(
      join(outputDir, "dashboard-qa-spec.json"),
      JSON.stringify({ ...inputSpec, scenarios: [{ ...scenario, tests: [...scenario.tests, added] }] }),
    );
    // The recorded answer only knows "shows score", which was not asked for.
    await expect(runStage()).rejects.toMatchObject({ exitCode: 4 });
    expect(readDoc()).toBe(kept);
    const query = readFileSync(join(outputDir, "dashboard-hermes-abstract-query.txt"), "utf8");
    expect(query).toContain('"title": "shows plan"');
    expect(query).not.toContain('"title": "shows score"');

    answer({ livePlan: "No tests to plan.", documents: DOCUMENTS });
    expect(await runStage()).toBe(true);
    expect(readDoc()).toContain("this check was never planned");
    expect(read("dashboard-qa-abstract-audit.json").coverage).toMatchObject({ planned: 1, addressed: 0, missing: ["shows plan"] });
    expect(await runStage()).toBe(true);
  });

  it.each(["## FREE", "### ACTIVE", "# Notes"])("to not take the agent's own heading %s for an edit by a person", async (heading) => {
    const { livePlan } = JSON.parse(readFileSync(join(fixtureDir, "abstract.json"), "utf8"));
    answer({ livePlan: `${livePlan}\n\n${heading}\n\nMore about this group.\n`, documents: DOCUMENTS });
    await runStage();

    expect(readDoc()).not.toContain("More about this group.");
    // An edited block would stop --force with a conflict.
    expect(await runStage("--force")).toBe(true);
  });

  it("to leave the document alone when the agent answers with nothing", async () => {
    await runStage();
    const before = readDoc();
    answer({ livePlan: "", documents: DOCUMENTS });

    await expect(runStage("--force")).rejects.toMatchObject({ exitCode: 4 });
    expect(readDoc()).toBe(before);
  });
});

describe("scenario section headings", () => {
  it("demotes them instead of rejecting the plan as an invented test", () => {
    const withSection = plan(
      "### ACTIVE [always-run]",
      "",
      "### ACTIVE — shows score",
      "Given: the user is signed in",
      "When: the dashboard finishes loading",
      "Then: a numeric score is displayed",
      "Never: the score area renders an error state or stays empty",
    );

    const result = normalizeAbstractAiResult(baseSpec, { livePlan: withSection });

    expect(result.ok).toBe(true);
    // Left as `###` the judge would count the section as a check nobody planned.
    expect(result.livePlan).toContain("## ACTIVE [always-run]");
    expect(result.livePlan!.match(/^###\s/gm)).toHaveLength(1);
    expect(result.audit.coverage).toMatchObject({ planned: 1, addressed: 1 });
  });
});
