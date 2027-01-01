import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBrowseChecklist, SPEC_READER_VERSION } from "../spec-annotation-reader.mjs";
import { ensureProjectConfig } from "../page-qa-paths.mjs";
import { hashSpecDefinition } from "../spec-hash.mjs";
import { hashSpecSources, loadSpecSourceFiles } from "../qa-spec-artifacts.mjs";
import { readSpecDocuments, resolveSpecForJudge } from "../resolve-spec-for-judge.mjs";
import { resetProjectConfigForTests } from "../hermes-qa-project-config.mjs";
import { makeProject, removeDir } from "./refactor-trace-fixtures.mjs";
import { writeCurrentSpecDocs } from "./spec-doc-fixture.mjs";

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

function writeDocuments() {
  return writeCurrentSpecDocs(join(specDir, "demo.qa-spec"), {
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

describe("readSpecDocuments as documents that match the tests", () => {
  it("to be the folder's name, the documents' hash and each check's own block", () => {
    const hash = writeDocuments();
    const [score, badge] = buildBrowseChecklist(DEFINITION);

    const documents = readSpecDocuments("demo", DEFINITION);

    expect(documents.source).toBe("demo.qa-spec");
    expect(documents.hash).toBe(hash);
    expect(documents.planFor([badge.checkId]).match(/^### .*$/gm)).toEqual(["### ACTIVE — shows the plan badge"]);
    expect(documents.planFor([score.checkId, badge.checkId]).match(/^### /gm)).toHaveLength(2);
  });

  it("to be every document with the tests in it, for the survey to choose from", () => {
    writeDocuments();

    const [document, ...others] = readSpecDocuments("demo", DEFINITION).documents;

    expect(others).toEqual([]);
    expect(document.readWhen).toBe("always");
    expect(document.tests.map(test => test.checkId)).toEqual(buildBrowseChecklist(DEFINITION).map(check => check.checkId));
  });
});

describe("readSpecDocuments as documents the judge must not use", () => {
  const refusal = (action: () => unknown) => {
    try {
      action();
    } catch (error) {
      return error as { exitCode: number; message: string; hint: string };
    }
    throw new Error("expected a refusal");
  };

  it("to be exit 2 naming spec-doc when the page has none", () => {
    const error = refusal(() => readSpecDocuments("demo", DEFINITION));

    expect(error.exitCode).toBe(2);
    expect(error.message).toContain("has no spec documents");
    expect(error.hint).toContain("spec-doc --page=demo");
  });

  it("to be exit 2 naming only the test that changed since its block was written", () => {
    writeDocuments();
    editTestFile('await expect(page.getByText("98")).toBeVisible();');

    const error = refusal(() => readSpecDocuments("demo", DEFINITION));

    expect(error.exitCode).toBe(2);
    expect(error.message).toContain('"shows health score" (changed since its block was written)');
    expect(error.message).not.toContain("shows the plan badge");
  });
});
