/**
 * What the judge judges against: the page's `spec` artifact and its spec
 * document, each checked against the tests on disk.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { resolveSpecDir, resolveSpecDocPath } from "./page-qa-paths.mjs";
import { hashSpecSources, loadSpecSourceFiles } from "./qa-spec-artifacts.mjs";
import {
  assertSpecDocCurrent,
  currentDocTests,
  hashSpecDoc,
  renderRunCopy,
  unwrittenCheckIds,
} from "./qa-spec-doc.mjs";
import { SPEC_READER_VERSION } from "./spec-annotation-reader.mjs";
import { hashSpecDefinition } from "./spec-hash.mjs";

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
 * The page's spec document, refused with exit 2 unless it was written from the
 * tests as they are now.
 *
 * @param {string} page
 * @param {any} definition the `spec` artifact
 * @returns {{ source: string, hash: string, planFor: (checkIds: string[]) => string }}
 */
export function readSpecDocument(page, definition) {
  const path = resolveSpecDocPath(page);
  const specDir = resolveSpecDir(page);
  const markdown = existsSync(path) ? readFileSync(path, "utf8") : null;
  const sources = existsSync(specDir) ? loadSpecSourceFiles(specDir) : {};
  assertSpecDocCurrent(markdown, currentDocTests(definition, sources), { page, path });
  return {
    source: basename(path),
    hash: hashSpecDoc(markdown),
    planFor: checkIds => renderRunCopy(markdown, checkIds),
    unwritten: unwrittenCheckIds(markdown),
  };
}
