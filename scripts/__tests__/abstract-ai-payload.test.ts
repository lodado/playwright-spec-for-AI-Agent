import { describe, expect, it } from "vitest";
import { buildGwtPromptSpec, MAX_SOURCE_CHARS } from "../abstract-ai-payload.mjs";
import { buildAbstractHermesQuery } from "../run-hermes-spec-abstractor.mjs";

describe("buildGwtPromptSpec", () => {
  it("to be: passes a test's describe context to the abstraction agent", () => {
    const compact = buildGwtPromptSpec({
      scenarios: [{ scenarioId: "S", tests: [
        { title: "shows result", checkId: "c", livePolicyAnnotation: "readonly", context: ["as is: a document awaiting review is open"] },
        { title: "no context", checkId: "d", livePolicyAnnotation: "readonly" },
      ] }],
    });
    expect(compact.scenarios[0].tests[0].context).toEqual(["as is: a document awaiting review is open"]);
    expect("context" in compact.scenarios[0].tests[1]).toBe(false);
  });

  it("to be: tells the abstraction agent that a no-confirm test still runs and restates its precondition", () => {
    const query = buildAbstractHermesQuery({ scenarios: [] });
    expect(query).toContain("The test still runs: Then is that observable state, never `skip`.");
    expect(query).toContain("An `as is:` entry is the precondition: restate it in Given");
  });

  it("includes only qaLivePolicy annotation per test", () => {
    const compact = buildGwtPromptSpec({
      scenarios: [
        {
          scenarioId: "CREDIT_BVA",
          page: "dashboard",
          label: "BVA",
          sourceFile: "dashboard-credit-bva.spec.ts",
          alwaysRun: true,
          liveSkip: false,
          tests: [
            {
              title: "credit zero",
              checkId: "to-be-0",
              livePolicyAnnotation: "mock-judgment",
              liveRunPolicy: "judgment-mock-api",
              stagingMode: "read-only",
            },
          ],
        },
      ],
    });

    expect(compact.scenarios[0]).toMatchObject({
      scenarioId: "CREDIT_BVA",
      alwaysRun: true,
    });
    expect(compact.scenarios[0].tests[0]).toMatchObject({
      title: "credit zero",
      checkId: "to-be-0",
      qaLivePolicy: "mock-judgment",
    });
    expect(compact.scenarios[0].tests[0]).not.toHaveProperty("liveRunPolicy");
    expect(compact.scenarios[0]).not.toHaveProperty("fileAnnotations");
  });

  it("to carry every declared annotation so the plan is written against the contract", () => {
    const compact = buildGwtPromptSpec({
      scenarios: [
        {
          scenarioId: "ACTIVE",
          page: "dashboard",
          label: "Active",
          sourceFile: "dash.spec.ts",
          fixtures: { logo: "tests/fixtures/logo.png" },
          tests: [
            {
              title: "shows plan",
              checkId: "shows-plan",
              livePolicyAnnotation: "safe-interaction",
              liveRunPolicy: "executable-interaction",
              fixtures: { avatar: "tests/fixtures/avatar.png" },
            },
          ],
        },
      ],
    });

    expect(compact.scenarios[0]).toMatchObject({
      page: "dashboard",
      fixtures: { logo: "tests/fixtures/logo.png" },
    });
    expect(compact.scenarios[0].tests[0]).toMatchObject({
      qaLivePolicy: "safe-interaction",
      fixtures: { avatar: "tests/fixtures/avatar.png" },
    });
  });

  // Only safe-interaction may attach a file live; a fixture shown on any other
  // test made the plan say "upload" for a check the judge can never upload in.
  it.each([
    ["safe-interaction-no-confirm", "judgment-interaction-no-confirm"],
    ["readonly", "executable-readonly"],
  ])("to withhold fixtures from a %s test", (annotation, liveRunPolicy) => {
    const compact = buildGwtPromptSpec({
      scenarios: [
        {
          scenarioId: "ACTIVE",
          label: "Active",
          sourceFile: "dash.spec.ts",
          tests: [
            {
              title: "shows the file name",
              checkId: "shows-the-file-name",
              livePolicyAnnotation: annotation,
              liveRunPolicy,
              fixtures: { upload: "fixtures/a.png" },
            },
          ],
        },
      ],
    });
    expect(compact.scenarios[0].tests[0]).toEqual({
      title: "shows the file name",
      checkId: "shows-the-file-name",
      qaLivePolicy: annotation,
    });
  });

  const specWith = (liveRunPolicy: string, annotation: string) => ({
    scenarios: [
      {
        scenarioId: "ACTIVE",
        label: "Active",
        sourceFile: "dash.spec.ts",
        tests: [{ title: "shows plan", checkId: "shows-plan", livePolicyAnnotation: annotation, liveRunPolicy }],
      },
    ],
  });
  const sourceWith = (body: string) => ({
    "dash.spec.ts": `test("shows plan", async ({ page }) => {\n${body}\n});\n`,
  });

  it("to carry the test body as reference for a title that leaves something unclear", () => {
    const compact = buildGwtPromptSpec(
      specWith("executable-readonly", "readonly"),
      sourceWith('  await expect(page.getByTestId("plan")).toHaveText("Growth");')
    );
    expect(compact.scenarios[0].tests[0]).toEqual({
      title: "shows plan",
      checkId: "shows-plan",
      qaLivePolicy: "readonly",
      source: 'await expect(page.getByTestId("plan")).toHaveText("Growth");',
    });
  });

  it.each([
    ["subscription-mutation", "blocked-mutation"],
    ["skip", "blocked-live-skip"],
  ])("to withhold the body of a %s test, which never runs live", (annotation, liveRunPolicy) => {
    const compact = buildGwtPromptSpec(specWith(liveRunPolicy, annotation), sourceWith("  await pay();"));
    expect(compact.scenarios[0].tests[0]).not.toHaveProperty("source");
  });

  it.each([
    [MAX_SOURCE_CHARS, false],
    [MAX_SOURCE_CHARS + 1, true],
  ])("to cut a body only past the limit (%i characters: cut %s)", (length, cut) => {
    const compact = buildGwtPromptSpec(specWith("executable-readonly", "readonly"), sourceWith("a".repeat(length)));
    const { source } = compact.scenarios[0].tests[0] as { source: string };
    expect(source.startsWith("a".repeat(MAX_SOURCE_CHARS))).toBe(true);
    expect(source.includes("// … cut at")).toBe(cut);
  });
});

describe("buildAbstractHermesQuery", () => {
  it("demands a Never clause per block and mutations: 0 for readonly", () => {
    const query = buildAbstractHermesQuery({ task: "abstract-qa-spec-gwt" });

    expect(query).toContain("`Never:` line");
    expect(query).toContain("mutations: 0");
    expect(query).toContain("Never invent a test");
    expect(query).toContain("Never: ...");
  });

  // Measured on 12 plans: with the code as the authority every plan dropped a
  // claim only the title made; with the title alone the agent guessed.
  it("to make the title the claim and the code only a reference", () => {
    const query = buildAbstractHermesQuery({ task: "abstract-qa-spec-gwt" });

    expect(query).toContain("If the title claims more than the code checks, keep the title's claim.");
    expect(query).toContain("Use the code only to resolve what the title leaves unclear");
    expect(query).toContain("Never mention test ids, selectors, element indexes or code.");
    expect(query).toContain("The live policy outranks the code");
  });

  // A `Then` that repeats a label invites the judge to compare words, and it must not.
  it("to ask for what a user gets, and for a `Never` that no other wording or value sets off", () => {
    const query = buildAbstractHermesQuery({ task: "abstract-qa-spec-gwt" });

    expect(query).toContain("`Then` is the promise of the title: what a user gets, not which words are on the screen.");
    expect(query).toContain("Other wording or another value is never such an observation.");
  });
});

describe("buildAbstractHermesQuery safety rules", () => {
  it("keeps approved interactions executable rather than turning uploads into skip", () => {
    const query = buildAbstractHermesQuery({ task: "abstract-qa-spec-gwt" });
    expect(query).toContain("`safe-interaction` authorizes");
    expect(query).toContain("declared fixture uploads");
    expect(query).toContain("Do not replace its expected outcome with `skip`");
  });

  it("to forbid planning a confirm click for safe-interaction-no-confirm", () => {
    const query = buildAbstractHermesQuery({ task: "abstract-qa-spec-gwt" });

    // Naming the policy is not enough: the judge follows the plan, so a plan
    // that says "click 확인" mutates live state no matter what the policy meant.
    expect(query).toContain("safe-interaction-no-confirm` means");
    expect(query).toContain("never instruct clicking confirm");
  });

  it("to keep setup steps in When so nobody assumes a pre-opened dialog", () => {
    const query = buildAbstractHermesQuery({ task: "abstract-qa-spec-gwt" });

    expect(query).toContain("belongs in When");
  });
});
