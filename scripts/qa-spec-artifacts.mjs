import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "./errors.mjs";
import {
  getProjectConfig,
  mergeUploadFixtures,
  resolveDefaultUploadFixtures,
  resolveFixturePaths,
} from "./hermes-qa-project-config.mjs";
import { hashJson } from "./spec-hash.mjs";
import { listAnnotatedSpecFiles } from "./page-qa-paths.mjs";

export function loadSpecSourceFiles(specDir) {
  const files = listAnnotatedSpecFiles(specDir);
  const result = {};
  for (const file of files) {
    result[file] = readFileSync(join(specDir, file), "utf8");
  }
  return result;
}

/**
 * Every Markdown file of a page's document folder, notes included. None when the
 * page has no folder yet.
 *
 * @param {string} dir
 * @returns {import("./qa-spec-doc.mjs").SpecDocFile[]}
 */
export function loadSpecDocs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(file => file.endsWith(".md") && !file.startsWith("."))
    .sort()
    .map(file => ({ name: file.slice(0, -".md".length), markdown: readFileSync(join(dir, file), "utf8") }));
}

/**
 * Write what an update changed: files that read the same as `before` are not
 * touched. An agent works on an update for minutes, so a file that somebody
 * changed in the meantime stops all of it.
 */
export function saveSpecDocs(dir, before, { files, deleted }) {
  const read = new Map(before.map(file => [file.name, file.markdown]));
  const onDisk = new Map(loadSpecDocs(dir).map(file => [file.name, file.markdown]));
  const changed = files.filter(file => read.get(file.name) !== file.markdown);
  const overtaken = [...changed.map(file => file.name), ...deleted].filter(name => onDisk.get(name) !== read.get(name));
  if (overtaken.length > 0) {
    throw new UsageError(`Somebody changed ${overtaken.map(name => `${name}.md`).join(", ")} in ${dir} during this run.`, {
      hint: "Nothing was written. Run the command again to start from the files as they are now.",
    });
  }
  // A new file may differ from a deleted one only in case, and on macOS and Windows that is the same file.
  for (const name of deleted) rmSync(join(dir, `${name}.md`));
  if (changed.length > 0) mkdirSync(dir, { recursive: true });
  for (const { name, markdown } of changed) writeFileSync(join(dir, `${name}.md`), markdown);
}

/**
 * `sourceHash` for the `spec` stage: every `.spec.ts` in the directory (not
 * just the annotated ones — adding an annotation is itself a change) plus the
 * abstraction rules version, so a parser change invalidates downstream plans.
 */
export function hashSpecSources(specDir, rulesVersion) {
  const specSources = {};
  for (const file of readdirSync(specDir).filter(f => f.endsWith(".spec.ts")).sort()) {
    specSources[file] = readFileSync(join(specDir, file), "utf8");
  }
  return hashJson({ specSources, rulesVersion });
}

export function buildUploadFixturesPayload(specDefinition, page) {
  const projectRoot = getProjectConfig().root;
  const configDefaults = resolveDefaultUploadFixtures(page);
  const resolvedDefaults = resolveFixturePaths(configDefaults, projectRoot);
  const byCheckId = {};

  for (const scenario of specDefinition?.scenarios ?? []) {
    const scenarioDefaults = mergeUploadFixtures(
      configDefaults,
      scenario.fixtures ?? {}
    );
    for (const test of scenario.tests ?? []) {
      const merged = mergeUploadFixtures(scenarioDefaults, test.fixtures ?? {});
      if (Object.keys(merged).length === 0) continue;
      byCheckId[test.checkId] = resolveFixturePaths(merged, projectRoot);
    }
  }

  const payload = {
    projectRoot,
    defaults: resolvedDefaults,
    byCheckId,
  };

  for (const absPath of missingFixturePaths(payload)) {
    console.warn(`QA fixture missing on disk: ${absPath}`);
  }

  return payload;
}

/** Absolute fixture paths the spec references that are not on disk. */
export function missingFixturePaths(payload) {
  const all = new Set([
    ...Object.values(payload?.defaults ?? {}),
    ...Object.values(payload?.byCheckId ?? {}).flatMap(entry =>
      Object.values(entry)
    ),
  ]);
  return [...all].filter(absPath => !existsSync(absPath));
}

/**
 * A fixture that does not exist is a `spec`-time authoring bug. Letting it
 * through only moves the failure to the judge run, where it looks like the
 * product broke rather than like a wrong `@qa-fixture:` path.
 */
export function assertFixturesExist(specDefinition, page, { allowMissing = false } = {}) {
  const missing = missingFixturePaths(
    buildUploadFixturesPayload(specDefinition, page)
  );
  if (missing.length === 0 || allowMissing) return missing;

  throw new UsageError(
    `${missing.length} upload fixture(s) referenced by the QA spec do not exist:\n${missing
      .map(absPath => `  ${absPath}`)
      .join("\n")}`,
    {
      hint: "Create the file(s), fix the `// @qa-fixture: name=path` path (resolved against the project root), or re-run with --allow-missing-fixtures.",
    }
  );
}
