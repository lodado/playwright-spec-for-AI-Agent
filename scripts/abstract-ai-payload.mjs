/**
 * Compact payload for abstract-ai.
 *
 * The agent is given the test titles, every QA annotation the spec declares,
 * and each test's Playwright body as `source`. The title stays the claim: the
 * prompt lets the body settle only what a title leaves unclear. A body that
 * outranks its title produces a plan that paraphrases the implementation and
 * loses whatever the title claims beyond it.
 *
 * The annotations travel with it: they are the declared contract (which page,
 * which scenario, which policy, which upload fixtures), and the plan has to be
 * written against that contract rather than against a guess at it.
 */
import { parseSections } from "./normalize-abstracted-spec.mjs";
import { testBody } from "./qa-spec-doc.mjs";
import { isLiveSkippedTest } from "./spec-live-filter.mjs";

/** Long enough for a real flow; past it a body stops clarifying its title. */
export const MAX_SOURCE_CHARS = 3_200;

/**
 * @param {any} spec
 * @param {Record<string, string>} sources spec file name -> source text
 */
export function buildGwtPromptSpec(spec, sources = {}) {
  const sourceOf = (scenario, test) => {
    const body = testBody(sources, { sourceFile: scenario.sourceFile, title: test.title }).trim();
    return body.length > MAX_SOURCE_CHARS
      ? `${body.slice(0, MAX_SOURCE_CHARS)}\n// … cut at ${MAX_SOURCE_CHARS} characters`
      : body;
  };
  return {
    scenarios: (spec?.scenarios ?? []).map(scenario => ({
      scenarioId: scenario.scenarioId,
      label: scenario.label,
      sourceFile: scenario.sourceFile,
      ...(scenario.page ? { page: scenario.page } : {}),
      ...(scenario.alwaysRun ? { alwaysRun: true } : {}),
      ...(scenario.liveSkip ? { liveSkip: true } : {}),
      ...(scenario.fixtures ? { fixtures: scenario.fixtures } : {}),
      tests: (scenario.tests ?? []).map(test => ({
        title: test.title,
        ...(test.context ? { context: test.context } : {}),
        checkId: test.checkId,
        qaLivePolicy: test.livePolicyAnnotation ?? null,
        // Only safe-interaction may attach a file live (the judge's upload tool
        // refuses every other policy), so no other test is told it uploads.
        ...(test.fixtures && test.liveRunPolicy === "executable-interaction"
          ? { fixtures: test.fixtures }
          : {}),
        // A blocked test never runs live, so its code has nothing to clarify.
        ...(!isLiveSkippedTest(test) && sourceOf(scenario, test)
          ? { source: sourceOf(scenario, test) }
          : {}),
      })),
    })),
  };
}

/**
 * The documents whose `Read when` line the agent has to write, each with all of
 * its tests. A test that is being written travels with its code in the spec; the
 * others bring the precondition their block already states.
 *
 * @param {ReturnType<typeof import("./qa-spec-doc-set.mjs").compareSpecDocs>} comparison
 * @param {ReturnType<typeof import("./qa-spec-doc-set.mjs").planSpecDocUpdate>} update
 */
export function buildDocumentsPayload({ entries }, { lines, write }) {
  const writing = new Set(write.map(test => test.checkId));
  const blocks = new Map(entries.map(({ test, block }) => [test.checkId, block]));
  return lines.map(({ id, name, readWhen, tests }) => ({
    id,
    name,
    readWhen,
    tests: tests.map(test => ({
      title: `${test.scenarioId} — ${[...test.context, test.title].join(" > ")}`,
      ...(writing.has(test.checkId) ? {} : { given: parseSections(blocks.get(test.checkId).body.split("\n")).given }),
    })),
  }));
}
