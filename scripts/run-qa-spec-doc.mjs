#!/usr/bin/env node
/**
 * spec-doc — read the page's Playwright tests and bring its spec documents up to
 * date: `spec` followed by `abstract-ai`.
 *
 * Usage:
 *   npx playwright-spec-for-ai-agent spec-doc --page=dashboard
 *   npx playwright-spec-for-ai-agent spec-doc --page=dashboard --on-conflict=keep
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runMain } from "./errors.mjs";
import { run as readTests } from "./extract-page-e2e-spec.mjs";
import { run as writeDocuments } from "./run-hermes-spec-abstractor.mjs";

export async function run(argv) {
  await readTests(argv);
  await writeDocuments(argv);
}

const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) runMain(() => run(process.argv.slice(2)));
