/**
 * Writes a page's spec documents the way `spec-doc` leaves them for the given
 * tests, so a stage under test finds them current: one per describe. The
 * sentences are the caller's; the default is one valid block body for every
 * test and documents that are always read.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentDocTests } from "../qa-spec-doc.mjs";
import { applySpecDocUpdate, compareSpecDocs, hashSpecDocs, planSpecDocUpdate } from "../qa-spec-doc-set.mjs";

const DEFAULT_BODY = "Given: the page is open\nWhen: read the page\nThen: it shows the value; mutations: 0\nNever: an error is shown";

/**
 * @param {string} dir the page's document folder
 * @param {{ page: string, definition: any, sources?: Record<string, string>, body?: string,
 *           headOf?: (tests: any[]) => { name?: string, readWhen: string } }} content
 * @returns {string} the documents' hash, as a judgment records it
 */
export function writeCurrentSpecDocs(dir, { page, definition, sources = {}, body = DEFAULT_BODY, headOf = () => ({ readWhen: "always" }) }) {
  const comparison = compareSpecDocs([], currentDocTests(definition, sources));
  const update = planSpecDocUpdate(comparison);
  const { files } = applySpecDocUpdate(comparison, {
    page,
    update,
    written: new Map(update.write.map(test => [test.checkId, { body }])),
    heads: new Map(update.lines.map(line => [line.id, headOf(line.tests)])),
  });
  mkdirSync(dir, { recursive: true });
  for (const { name, markdown } of files) writeFileSync(join(dir, `${name}.md`), markdown);
  return hashSpecDocs(files);
}
