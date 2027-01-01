/**
 * What the judge judges against: the page's `spec` artifact and its spec
 * documents, each checked against the tests on disk.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { resolveSpecDir, resolveSpecDocsDir } from "./page-qa-paths.mjs";
import { hashSpecSources, loadSpecDocs, loadSpecSourceFiles } from "./qa-spec-artifacts.mjs";
import { currentDocTests } from "./qa-spec-doc.mjs";
import {
  assertSpecDocsCurrent,
  hashSpecDocs,
  listDocuments,
  renderRunCopy,
  unwrittenCheckIds,
} from "./qa-spec-doc-set.mjs";
import { SPEC_READER_VERSION } from "./spec-annotation-reader.mjs";
import { hashSpecDefinition } from "./spec-hash.mjs";

/** @import { SituationDocument } from "./judge-situation.mjs" */

/**
 * The `spec` artifact of a page, and whether the spec files changed after it
 * was read. An artifact written before that stamp existed, and a spec directory
 * that is not on this machine, are unverifiable rather than stale.
 *
 * @param {{ specJson: string }} paths
 * @param {string} page
 * @returns {{ path: string, definition: any, specHash: string,
 *   staleness: { ok: boolean, expected: string | null, actual: string | null } } | null}
 */
export function resolveSpecForJudge(paths, page) {
  if (!existsSync(paths.specJson)) return null;
  const definition = JSON.parse(readFileSync(paths.specJson, "utf8"));
  const specDir = resolveSpecDir(page);
  const expected = definition?.specSourcesHash ?? null;
  const actual = existsSync(specDir) ? hashSpecSources(specDir, SPEC_READER_VERSION) : null;
  return {
    path: paths.specJson,
    definition,
    specHash: hashSpecDefinition(definition),
    staleness: { ok: expected === null || actual === null || expected === actual, expected, actual },
  };
}

/**
 * The page's spec documents, refused with exit 2 unless they were written from
 * the tests as they are now.
 *
 * @param {string} page
 * @param {any} definition the `spec` artifact
 * @returns {{ source: string, hash: string, planFor: (checkIds: string[]) => string, documents: SituationDocument[], unwritten: string[] }}
 */
export function readSpecDocuments(page, definition) {
  const path = resolveSpecDocsDir(page);
  const specDir = resolveSpecDir(page);
  const files = loadSpecDocs(path);
  const sources = existsSync(specDir) ? loadSpecSourceFiles(specDir) : {};
  const comparison = assertSpecDocsCurrent(files, currentDocTests(definition, sources), { page, path });
  return {
    source: basename(path),
    hash: hashSpecDocs(files),
    planFor: checkIds => renderRunCopy(files, checkIds),
    documents: listDocuments(comparison),
    unwritten: unwrittenCheckIds(files),
  };
}
