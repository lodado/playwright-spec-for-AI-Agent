import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBrowseChecklist, SPEC_READER_VERSION } from "../spec-annotation-reader.mjs";
import { ensureProjectConfig } from "../page-qa-paths.mjs";
import { hashSpecDefinition } from "../spec-hash.mjs";
import { hashSpecSources, loadSpecSourceFiles } from "../qa-spec-artifacts.mjs";
import { readSpecDocument, resolveSpecForJudge } from "../resolve-spec-for-judge.mjs";
import { resetProjectConfigForTests } from "../hermes-qa-project-config.mjs";
import { makeProject, removeDir } from "./refactor-trace-fixtures.mjs";
import { writeCurrentSpecDoc } from "./spec-doc-fixture.mjs";

const DEFINITION = {
  scenarios: [
    {
      scenarioId: "ACTIVE",
      label: "Demo - ACTIVE",
      sourceFile: "demo.spec.ts",
      tests: [
        { title: "shows health score", liveRunPolicy: "executable-readonly" },
        { title: "shows the plan badge", liveRunPolicy: "executable-readonly" },
      ],
    },
  ],
};
const OTHER_HASH = `sha256:${"0".repeat(64)}`;

let project: ReturnType<typeof makeProject>;
let specDir: string;
let paths: { specJson: string };

beforeEach(async () => {
  resetProjectConfigForTests();
  project = makeProject();
  await ensureProjectConfig(project.argv);
  specDir = join(project.root, "specs");
  paths = { specJson: join(project.outputDir, "demo-qa-spec.json") };
});

afterEach(() => {
  resetProjectConfigForTests();
  removeDir(project.root);
});

function writeSpec(stamps: Record<string, unknown> = {}) {
  const artifact = { ...DEFINITION, ...stamps };
  writeFileSync(paths.specJson, JSON.stringify(artifact));
  return artifact;
}

function writeDocument() {
  return writeCurrentSpecDoc(join(specDir, "demo.qa-spec.md"), {
    page: "demo",
    definition: DEFINITION,
    sources: loadSpecSourceFiles(specDir),
  });
}

function editTestFile(body: string) {
  writeFileSync(
    join(specDir, "demo.spec.ts"),
    `// @qa-page: demo\n// @qa-scenario: ACTIVE\n\n// @qa-live-policy: readonly\ntest("shows health score", async ({ page }) => { ${body} });\n`,
  );
}

describe("resolveSpecForJudge as the `spec` artifact of a page", () => {
  it("to be current while the spec files are the ones it was read from", () => {
    const artifact = writeSpec({ specSourcesHash: hashSpecSources(specDir, SPEC_READER_VERSION) });

    const resolved = resolveSpecForJudge(paths, "demo")!;

    expect(resolved.staleness.ok).toBe(true);
    expect(resolved.path).toBe(paths.specJson);
    expect(resolved.specHash).toBe(hashSpecDefinition(artifact));
  });

  it("to be stale, with both hashes, once a spec file changed", () => {
    const before = hashSpecSources(specDir, SPEC_READER_VERSION);
    writeSpec({ specSourcesHash: before });
    editTestFile("await page.reload();");

    expect(resolveSpecForJudge(paths, "demo")!.staleness).toEqual({
      ok: false,
      expected: before,
      actual: hashSpecSources(specDir, SPEC_READER_VERSION),
    });
  });

  it("to be unverifiable rather than stale without a stamp, or without the spec files", () => {
    writeSpec();
    expect(resolveSpecForJudge(paths, "demo")!.staleness).toMatchObject({ ok: true, expected: null });

    writeSpec({ specSourcesHash: OTHER_HASH });
    rmSync(specDir, { recursive: true });
    expect(resolveSpecForJudge(paths, "demo")!.staleness).toEqual({ ok: true, expected: OTHER_HASH, actual: null });
  });

  it("to be null when `spec` never ran", () => {
    expect(resolveSpecForJudge(paths, "demo")).toBeNull();
  });
});

describe("readSpecDocument as a document that matches the tests", () => {
  it("to be its name, its hash and each check's own block", () => {
    const hash = writeDocument();
    const [score, badge] = buildBrowseChecklist(DEFINITION);

    const document = readSpecDocument("demo", DEFINITION);

    expect(document.source).toBe("demo.qa-spec.md");
    expect(document.hash).toBe(hash);
    expect(document.planFor([badge.checkId]).match(/^### .*$/gm)).toEqual(["### ACTIVE — shows the plan badge"]);
    expect(document.planFor([score.checkId, badge.checkId]).match(/^### /gm)).toHaveLength(2);
  });
});

describe("readSpecDocument as a document the judge must not use", () => {
  const refusal = (action: () => unknown) => {
    try {
      action();
    } catch (error) {
      return error as { exitCode: number; message: string; hint: string };
    }
    throw new Error("expected a refusal");
  };

  it("to be exit 2 naming spec-doc when the page has no document", () => {
    const error = refusal(() => readSpecDocument("demo", DEFINITION));

    expect(error.exitCode).toBe(2);
    expect(error.message).toContain("has no spec document");
    expect(error.hint).toContain("spec-doc --page=demo");
  });

  it("to be exit 2 naming only the test that changed since its block was written", () => {
    writeDocument();
    editTestFile('await expect(page.getByText("98")).toBeVisible();');

    const error = refusal(() => readSpecDocument("demo", DEFINITION));

    expect(error.exitCode).toBe(2);
    expect(error.message).toContain('"shows health score" (changed since its block was written)');
    expect(error.message).not.toContain("shows the plan badge");
  });
});
