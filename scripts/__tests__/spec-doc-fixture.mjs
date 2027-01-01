/**
 * Writes a page's spec document the way `spec-doc` leaves it for the given
 * tests, so a stage under test finds a current document. The sentences are the
 * caller's; the default is one valid block body for every test.
 */
import { writeFileSync } from "node:fs";
import {
  applySpecDocUpdate,
  compareSpecDoc,
  currentDocTests,
  hashSpecDoc,
  planSpecDocUpdate,
} from "../qa-spec-doc.mjs";

const DEFAULT_BODY = "Given: the page is open\nWhen: read the page\nThen: it shows the value; mutations: 0\nNever: an error is shown";

/** @returns {string} the document's hash, as a judgment records it */
export function writeCurrentSpecDoc(path, { page, definition, sources = {}, body = DEFAULT_BODY }) {
  const tests = currentDocTests(definition, sources);
  const update = planSpecDocUpdate(compareSpecDoc(null, tests));
  const written = new Map(update.write.map(test => [test.checkId, { body }]));
  const markdown = applySpecDocUpdate(null, { page, tests, update, written });
  writeFileSync(path, markdown);
  return hashSpecDoc(markdown);
}
