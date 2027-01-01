/**
 * The spec document: one committed Markdown file per page that says what QA
 * checks, one Given/When/Then/Never block per test. `spec-doc` writes it, a
 * person reviews it, and `judge` judges against it and nothing else.
 *
 * Every block carries two fingerprints. `test` is the test it was written from,
 * so an edited test is noticed. `text` is the wording the agent wrote, so a
 * sentence a person changed is never overwritten without asking. Updates
 * replace whole blocks in place: everything else in the file stays byte for
 * byte, notes a person added between blocks included.
 *
 * Nothing here reads or writes a file.
 */
import { UsageError } from "./errors.mjs";
import { parseSections } from "./normalize-abstracted-spec.mjs";
import { buildBrowseChecklist, checkIdentity, extractTestBlocks } from "./spec-annotation-reader.mjs";
import { hashJson, hashText } from "./spec-hash.mjs";

const META_LINE = /^<!-- qa-spec (\{.*\}) -->\s*$/;
const POLICY_LINE = /^Policy: (.+?) · Source: .+$/;
const SECTIONS = ["given", "when", "then", "never"];
const MUTATIONS_ZERO = /mutations\s*:\s*0/i;

export const ON_CONFLICT_VALUES = ["rewrite", "keep"];

/** @typedef {{ checkId: string, scenarioId: string, label: string, title: string, policy: string, sourceFile: string, testHash: string }} DocTest */

/**
 * The tests the document has to cover, each with the fingerprint of everything
 * its block is written from. Whitespace in the body is collapsed so a formatter
 * run does not send every block back to the agent.
 *
 * @param {any} spec the `spec` artifact
 * @param {Record<string, string>} sources spec file name -> source text
 * @returns {DocTest[]}
 */
export function currentDocTests(spec, sources) {
  const annotations = (spec?.scenarios ?? [])
    .filter(scenario => !scenario.liveSkip)
    .flatMap(scenario => scenario.tests.map(test => ({ scenario, test })));

  return buildBrowseChecklist(spec).map((check, index) => {
    const { scenario, test } = annotations[index];
    const policy = test.livePolicyAnnotation ?? check.liveRunPolicy;
    return {
      checkId: check.checkId,
      scenarioId: check.scenarioId,
      label: scenario.label ?? "",
      title: check.title,
      policy,
      sourceFile: check.sourceFile,
      testHash: hashJson({
        title: check.title,
        context: check.context ?? [],
        policy,
        liveRunPolicy: check.liveRunPolicy,
        alwaysRun: check.alwaysRun,
        fixtures: check.liveRunPolicy === "executable-interaction" ? (check.fixtures ?? {}) : {},
        body: testBody(sources, check).replace(/\s+/g, " ").trim(),
      }),
    };
  });
}

/** The spec cut down to the given checks, scenarios left empty dropped. */
export function narrowSpecTo(spec, checkIds) {
  const wanted = new Set(checkIds);
  return {
    ...spec,
    scenarios: (spec?.scenarios ?? [])
      .map(scenario => ({
        ...scenario,
        tests: scenario.tests.filter(test => wanted.has(checkIdentity(scenario, test))),
      }))
      .filter(scenario => scenario.tests.length > 0),
  };
}

/** The Playwright body of one test, "" when its file is not among the sources. */
export function testBody(sources, { sourceFile, title }) {
  const source = sources?.[sourceFile];
  if (!source) return "";
  return extractTestBlocks(source).find(block => block.title === title)?.body ?? "";
}

function headingOf({ scenarioId, title }) {
  return `${scenarioId} — ${title}`;
}

function textHash(body) {
  return hashText(body.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim());
}

function renderBlock(test, { body, text = textHash(body), placeholder = false }) {
  const meta = { checkId: test.checkId, test: test.testHash, text, ...(placeholder ? { placeholder: true } : {}) };
  return [
    `### ${headingOf(test)}`,
    "",
    `<!-- qa-spec ${JSON.stringify(meta)} -->`,
    `Policy: ${test.policy} · Source: ${test.sourceFile}`,
    "",
    body.trim(),
    "",
    "",
  ].join("\n");
}

function readBlock(raw) {
  const [headingLine, ...lines] = raw.split(/\r?\n/);
  const heading = headingLine.replace(/^###\s+/, "").trim();
  const separator = heading.indexOf(" — ");
  let meta = null;
  let policy = null;
  const body = [];
  for (const line of lines) {
    const found = META_LINE.exec(line);
    if (found) {
      try {
        meta = JSON.parse(found[1]);
      } catch {
        meta = null;
      }
      continue;
    }
    const declared = policy === null ? POLICY_LINE.exec(line) : null;
    if (declared) {
      policy = declared[1];
      continue;
    }
    body.push(line);
  }
  const text = body.join("\n").trim();
  return {
    heading,
    title: separator === -1 ? heading : heading.slice(separator + 3),
    meta: typeof meta?.checkId === "string" ? meta : null,
    policy,
    body: text,
    edited: Boolean(meta) && textHash(text) !== meta.text,
  };
}

/** Split into segments whose raw text joins back to the input exactly. */
function parseSegments(markdown) {
  const segments = [];
  for (const line of markdown.split(/(?<=\n)/)) {
    const startsBlock = /^###\s/.test(line);
    const startsText = /^#{1,2}\s/.test(line);
    const last = segments.at(-1);
    if (startsBlock) segments.push({ kind: "block", raw: line });
    else if (!last || (startsText && last.kind === "block")) segments.push({ kind: "text", raw: line });
    else last.raw += line;
  }
  return segments.map(segment =>
    segment.kind === "block" ? { ...segment, ...readBlock(segment.raw) } : segment
  );
}

/** What is wrong with a block that claims to be up to date with its test. */
function contentProblems(test, block) {
  const problems = [];
  if (block.heading !== headingOf(test)) {
    problems.push(`"${test.title}": its heading reads "${block.heading}"; it must be "${headingOf(test)}".`);
  }
  if (block.policy !== test.policy) {
    problems.push(
      `"${test.title}": the document says policy ${JSON.stringify(block.policy)}, but the test declares ${JSON.stringify(test.policy)}. Only the test's @qa-live-policy annotation can change it.`
    );
  }
  const sections = parseSections(block.body.split("\n"));
  for (const name of SECTIONS) {
    if (sections[name]) continue;
    problems.push(`"${test.title}": the ${name[0].toUpperCase()}${name.slice(1)} line is missing or empty.`);
  }
  if (test.policy === "readonly" && !MUTATIONS_ZERO.test(block.body)) {
    problems.push(`"${test.title}": it is @qa-live-policy: readonly but no longer states \`mutations: 0\`.`);
  }
  if (/^skip(?:ped)?[.!]?$/i.test(sections.then)) {
    problems.push(`"${test.title}": its Then is "skip", but the test runs on live.`);
  }
  return problems;
}

/**
 * Compare the document with the tests on disk.
 *
 * A test is `new` (no block), `changed` (its block was written from an older
 * revision) or `current`. `orphans` are blocks whose test is gone. `problems`
 * are edits that make the document unusable whatever the tests say.
 *
 * @param {string | null} markdown null when the page has no document yet
 * @param {DocTest[]} tests
 */
export function compareSpecDoc(markdown, tests) {
  const segments = markdown === null ? [] : parseSegments(markdown);
  const problems = [];
  const blocks = new Map();
  for (const segment of segments) {
    if (segment.kind !== "block") continue;
    if (!segment.meta) {
      problems.push(`"${segment.title}": its \`<!-- qa-spec … -->\` comment is missing or unreadable, so it is tied to no test.`);
    } else if (blocks.has(segment.meta.checkId)) {
      problems.push(`"${segment.title}": the block appears twice.`);
    } else {
      blocks.set(segment.meta.checkId, segment);
    }
  }

  const entries = tests.map(test => {
    const block = blocks.get(test.checkId) ?? null;
    if (!block) return { test, block, state: "new" };
    if (block.meta.test !== test.testHash) return { test, block, state: "changed" };
    problems.push(...contentProblems(test, block));
    return { test, block, state: "current" };
  });
  const known = new Set(tests.map(test => test.checkId));
  const orphans = [...blocks.values()].filter(block => !known.has(block.meta.checkId));
  return { exists: markdown !== null, segments, entries, orphans, problems };
}

/**
 * Decide what an update writes, keeps and drops. A block a person edited is
 * only touched when `onConflict` says how; until then it is a conflict and the
 * caller must write nothing.
 *
 * @param {ReturnType<typeof compareSpecDoc>} comparison
 * @param {{ onConflict?: string | null, force?: boolean }} options
 */
export function planSpecDocUpdate({ entries, orphans }, { onConflict = null, force = false } = {}) {
  const update = { write: [], keep: [], remove: [], conflicts: [] };
  for (const { test, block, state } of entries) {
    if (state === "current" && !force && !(block.meta.placeholder && !block.edited)) continue;
    if (!block?.edited || onConflict === "rewrite") update.write.push(test);
    else if (block.policy !== test.policy) {
      // Sentences written for another policy may plan a step this one forbids,
      // so `keep` waits until the person has moved the block to the new policy.
      update.conflicts.push({
        title: test.title,
        reason: `its policy changed from ${JSON.stringify(block.policy)} to ${JSON.stringify(test.policy)}; adapt the sentences and the block's Policy line before keeping it`,
      });
    }
    else if (onConflict === "keep") update.keep.push(test);
    else update.conflicts.push({ title: test.title, reason: state === "current" ? "--force would replace it" : "its test changed" });
  }
  for (const block of orphans) {
    const removed = { checkId: block.meta.checkId, title: block.title };
    if (!block.edited || onConflict === "rewrite") update.remove.push(removed);
    else update.conflicts.push({ title: block.title, reason: "its test no longer exists" });
  }
  return update;
}

function sectionKey(test) {
  return `${test.scenarioId}\n${test.sourceFile}`;
}

function newDocumentHeader(page) {
  return [
    `# QA spec — ${page}`,
    "",
    "> What QA checks on this page, one block per test. `judge` judges against this file only.",
    "> Correct the sentences and commit them. The policy comes from each test's `@qa-live-policy`; change it there.",
    "> After a test changes, run `npx playwright-spec-for-ai-agent spec-doc --page=" + page + "`.",
    "",
    "",
  ].join("\n");
}

/**
 * The document after an update. `written` holds the agent's body for every
 * test in `update.write`.
 *
 * @param {string | null} markdown
 * @param {{ page: string, tests: DocTest[], update: ReturnType<typeof planSpecDocUpdate>,
 *           written: Map<string, { body: string, placeholder?: boolean }> }} change
 */
export function applySpecDocUpdate(markdown, { page, tests, update, written }) {
  if (markdown !== null && !update.write.length && !update.keep.length && !update.remove.length) {
    return markdown;
  }
  const testById = new Map(tests.map(test => [test.checkId, test]));
  const removed = new Set(update.remove.map(block => block.checkId));
  const kept = new Set(update.keep.map(test => test.checkId));
  const pending = new Map(update.write.map(test => [test.checkId, test]));

  const parsed = markdown === null
    ? [{ kind: "text", raw: newDocumentHeader(page) }]
    : parseSegments(markdown);
  const segments = parsed
    .filter(segment => !removed.has(segment.meta?.checkId))
    .map(segment => {
      const id = segment.meta?.checkId;
      if (pending.has(id)) {
        const test = pending.get(id);
        pending.delete(id);
        return { ...segment, raw: renderBlock(test, written.get(id)) };
      }
      // The recorded wording stays the agent's, so the block still counts as edited.
      if (kept.has(id)) {
        return { ...segment, raw: renderBlock(testById.get(id), { body: segment.body, text: segment.meta.text }) };
      }
      return segment;
    });

  for (const test of pending.values()) {
    const added = { kind: "block", meta: { checkId: test.checkId }, raw: renderBlock(test, written.get(test.checkId)) };
    const after = segments.findLastIndex(segment => {
      const owner = testById.get(segment.meta?.checkId);
      return owner !== undefined && sectionKey(owner) === sectionKey(test);
    });
    const position = after === -1 ? segments.length : after + 1;
    const previous = segments[position - 1];
    if (previous) previous.raw = `${previous.raw.trimEnd()}\n\n`;
    if (after === -1) {
      const label = test.label ? `${test.scenarioId} — ${test.label}` : test.scenarioId;
      segments.push({ kind: "text", raw: `## ${label}\n\n` }, added);
    } else {
      segments.splice(position, 0, added);
    }
  }
  return `${segments.map(segment => segment.raw).join("").trimEnd()}\n`;
}

/** Refuse edits that no update can repair on its own. */
export function assertSpecDocReadable({ problems }, { path }) {
  if (problems.length === 0) return;
  throw new UsageError(
    `The spec document ${path} cannot be used:\n${problems.map(problem => `  - ${problem}`).join("\n")}`,
    { hint: "Fix the lines above, or delete the block and run `spec-doc` to have it written again." }
  );
}

/**
 * The document `judge` may use: present, well-formed, and written from the
 * tests as they are now. Judging an older wording would report a verdict on a
 * check nobody has any more.
 *
 * @param {string | null} markdown
 * @param {DocTest[]} tests
 * @param {{ page: string, path: string }} where
 */
export function assertSpecDocCurrent(markdown, tests, { page, path }) {
  const command = `npx playwright-spec-for-ai-agent spec-doc --page=${page}`;
  if (markdown === null) {
    throw new UsageError(`Page "${page}" has no spec document: ${path}`, {
      hint: `Run: ${command}, review the file, then judge again.`,
    });
  }
  const comparison = compareSpecDoc(markdown, tests);
  assertSpecDocReadable(comparison, { path });
  const stale = [
    ...comparison.entries
      .filter(entry => entry.state !== "current")
      .map(({ test, state }) => `"${test.title}" (${state === "new" ? "has no block" : "changed since its block was written"})`),
    ...comparison.orphans.map(block => `"${block.title}" (its test no longer exists)`),
  ];
  if (stale.length > 0) {
    throw new UsageError(
      `The spec document ${path} does not match the tests:\n${stale.map(line => `  - ${line}`).join("\n")}`,
      { hint: `Run: ${command}, review the change, then judge again.` }
    );
  }
  return comparison;
}

/**
 * What an agent and a report read: the blocks, without the comments that tie
 * them to their tests. Notes outside the blocks are for people and stay out.
 *
 * @param {string} markdown
 * @param {string[] | null} checkIds only these blocks; null for all of them
 */
export function renderRunCopy(markdown, checkIds = null) {
  return parseSegments(markdown)
    .filter(segment => segment.kind === "block" && segment.meta)
    .filter(segment => checkIds === null || checkIds.includes(segment.meta.checkId))
    .map(({ heading, policy, body }) => `### ${heading}\nPolicy: ${policy}\n\n${body}\n`)
    .join("\n");
}

/** The tests whose block still holds the runner's placeholder, because the agent wrote nothing for them. */
export function unwrittenCheckIds(markdown) {
  return parseSegments(markdown)
    .filter(segment => segment.kind === "block" && segment.meta?.placeholder && !segment.edited)
    .map(segment => segment.meta.checkId);
}

/** Changes when a sentence or policy the judge reads changes, and only then. */
export function hashSpecDoc(markdown) {
  return hashText(renderRunCopy(markdown));
}
