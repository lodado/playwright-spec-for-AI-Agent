/**
 * The spec documents of a page: the folder `<page>.qa-spec/`, with one Markdown
 * file per situation an account or its data can be in.
 *
 * `judge` shows the agent the `Read when` lines only, and the agent opens the
 * documents that fit. So every test has to be in exactly one document, and a
 * document's line has to be about the tests that are in it now.
 *
 * The first split is one document per top-level `describe`. After that the
 * files are a person's: blocks are found by the id they carry, so an update
 * never undoes a move, a merge or a new file name. Updates replace whole blocks
 * and `Read when` lines; everything else stays byte for byte. Any other Markdown
 * file is somebody's notes and is left alone.
 *
 * Nothing here reads or writes a file.
 */
import { UsageError } from "./errors.mjs";
import { parseSections, plainText } from "./normalize-abstracted-spec.mjs";
import {
  blockProblems,
  hashTestSet,
  isGeneratedText,
  parseSpecDoc,
  renderBlock,
  renderBlockCopy,
  renderNewDocument,
  replaceReadWhen,
} from "./qa-spec-doc.mjs";
import { hashText } from "./spec-hash.mjs";

/** @import { SituationDocument } from "./judge-situation.mjs" */
/** @import { DocTest, SpecDocFile } from "./qa-spec-doc.mjs" */

export const ON_CONFLICT_VALUES = ["rewrite", "keep"];

/** Why `judge` cannot use the block of a test, by its state. */
const STALE = {
  new: "has no block",
  changed: "changed since its block was written",
  reassigned: "has another scenario now than in its block",
  renamed: "is in another file now than in its block",
};

const MAX_NAME_LENGTH = 60;

function readDocuments(files) {
  return files
    .map(parseSpecDoc)
    .filter(document => !document.isNotes)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

function isOfScenario(test, block) {
  return plainText(block.scenarioId) === plainText(test.scenarioId);
}

/**
 * The block of every test that has another id now, because its file or its
 * `@qa-scenario` is another one. Of two equal tests, what stayed the same has to
 * tell which is which: a guess could put one below the other's `Read when`
 * line, and the survey would leave it out without a word.
 */
function findMoved(tests, orphans) {
  const homes = new Map();
  const isSame = (test, { block }) => block.meta.test === test.testHash;
  const isNear = (test, { block }) => isOfScenario(test, block) || block.source === test.sourceFile;
  for (const fits of [(test, orphan) => isSame(test, orphan) && isNear(test, orphan), isSame]) {
    const taken = new Set(homes.values());
    const openTests = tests.filter(test => !homes.has(test.checkId));
    const openOrphans = orphans.filter(orphan => !taken.has(orphan));
    for (const test of openTests) {
      const [orphan, ...others] = openOrphans.filter(candidate => fits(test, candidate));
      if (!orphan || others.length > 0) continue;
      if (openTests.filter(twin => fits(twin, orphan)).length === 1) homes.set(test.checkId, orphan);
    }
  }
  return homes;
}

/**
 * Compare the documents with the tests on disk.
 *
 * A test is `new` (no block), `changed` (its block was written from an older
 * revision), `reassigned` (its block was written for another scenario, so for
 * another account), `renamed` (only its file is another one) or `current`.
 * `orphans` are blocks whose test is gone. `problems` are edits that make the
 * documents unusable whatever the tests say.
 *
 * @param {SpecDocFile[]} files every Markdown file of the folder
 * @param {DocTest[]} tests
 */
export function compareSpecDocs(files, tests) {
  const documents = readDocuments(files);
  const problems = [];
  const homes = new Map();
  for (const document of documents) {
    const file = `${document.name}.md`;
    if (document.readWhen.count > 1) {
      problems.push(`${file}: it has ${document.readWhen.count} \`Read when\` lines. Keep one that covers all of its tests.`);
    }
    for (const block of document.blocks) {
      const home = homes.get(block.meta?.checkId);
      if (!block.meta) {
        problems.push(`${file}: "${block.title}": its \`<!-- qa-spec … -->\` comment is missing or unreadable, so it is tied to no test. A note of your own needs a \`##\` heading.`);
      } else if (!home) {
        homes.set(block.meta.checkId, { document, block });
      } else {
        problems.push(home.document === document
          ? `${file}: "${block.title}": the block appears twice.`
          : `"${block.title}" is in ${home.document.name}.md and in ${file}. Keep one.`);
      }
    }
  }

  const known = new Set(checkIdsOf(tests));
  const homeless = [...homes.values()].filter(({ block }) => !known.has(block.meta.checkId));
  const moved = findMoved(tests.filter(test => !homes.has(test.checkId)), homeless);
  const entries = tests.map(test => {
    const { document = null, block = null } = homes.get(test.checkId) ?? moved.get(test.checkId) ?? {};
    if (!block) return { test, document, block, state: "new" };
    if (block.meta.test !== test.testHash) return { test, document, block, state: "changed" };
    const isMoved = moved.has(test.checkId);
    if (isMoved && !isOfScenario(test, block)) return { test, document, block, state: "reassigned" };
    problems.push(...blockProblems(test, block).map(problem => `${document.name}.md: ${problem}`));
    return { test, document, block, state: isMoved ? "renamed" : "current" };
  });
  const found = new Set(moved.values());
  return { files, documents, entries, orphans: homeless.filter(home => !found.has(home)), problems };
}

function checkIdsOf(tests) {
  return tests.map(test => test.checkId);
}

/**
 * Which document each test belongs to after the update. A test stays where its
 * block is, because a person may have put it there, until it leaves its
 * describe. Then it joins the nearest earlier test of its new describe, like a
 * new test does: below the old line it would be judged on the wrong account. A
 * describe that was retitled or moved as a whole keeps its documents, and so
 * does one with new tests only, as long as the blocks of its former ones tell
 * which. Any other describe gets a document of its own.
 *
 * @returns {Array<{ document: any, tests: DocTest[] }>} `document` is null for one that is still to be written
 */
function placeTests(documents, entries, orphans) {
  const places = new Map(documents.map(document => [document.name, { document, tests: [] }]));
  const isSettled = ({ test, block }) => block?.meta.describe === test.describe;
  const settled = new Set(entries.filter(isSettled).map(({ test }) => test.describe));
  const located = entries.map(entry => {
    const { test, document, block } = entry;
    const hasLeft = !isSettled(entry) && [test.describe, block?.meta.describe].some(describe => settled.has(describe));
    return { test, home: hasLeft ? null : document?.name };
  });

  const homes = new Map(orphans.map(({ document, block }) => [block.meta.describe, document.name]));
  for (const { test, home } of located.toReversed()) {
    if (home) homes.set(test.describe, home);
  }
  for (const { test, home } of located) {
    if (home) homes.set(test.describe, home);
    const name = homes.get(test.describe) ?? `new ${test.describe}`;
    if (!places.has(name)) places.set(name, { document: null, tests: [] });
    places.get(name).tests.push(test);
  }
  return [...places.values()];
}

/** Why an update may not touch a block that a person edited without being told how. */
function conflictReason({ test, block, state }) {
  if (state === "reassigned") return `its scenario changed from ${block.scenarioId} to ${test.scenarioId}`;
  return state === "changed" ? "its test changed" : "--force would replace it";
}

/**
 * Decide what an update writes, keeps and drops. A block a person edited is
 * only touched when `onConflict` says how; until then it is a conflict and the
 * caller must write nothing. A `Read when` line a person edited is always kept:
 * `notices` names its document when the tests in it changed, and `deserted`
 * when it has none any more.
 *
 * @param {ReturnType<typeof compareSpecDocs>} comparison
 * @param {{ onConflict?: string | null, force?: boolean }} options
 */
export function planSpecDocUpdate({ documents, entries, orphans }, { onConflict = null, force = false } = {}) {
  const update = {
    write: [], keep: [], renamed: [], remove: [], conflicts: [],
    lines: [], notices: [], deserted: [], places: placeTests(documents, entries, orphans),
  };
  for (const entry of entries) {
    const { test, block, state } = entry;
    const isWritten = ["current", "renamed"].includes(state) && !(block.meta.placeholder && !block.edited);
    if (isWritten && !force) {
      if (state === "renamed") update.renamed.push(test);
      continue;
    }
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
    else update.conflicts.push({ title: test.title, reason: conflictReason(entry) });
  }
  for (const { block } of orphans) {
    const removed = { checkId: block.meta.checkId, title: block.title };
    if (!block.edited || onConflict === "rewrite") update.remove.push(removed);
    else update.conflicts.push({ title: block.title, reason: "its test no longer exists", isGone: true });
  }

  const writing = new Set(checkIdsOf(update.write));
  const entryOf = new Map(entries.map(entry => [entry.test.checkId, entry]));
  for (const { document, tests } of update.places) {
    const line = document?.readWhen;
    if (tests.length === 0) {
      if (line.edited) update.deserted.push(document.name);
      continue;
    }
    const isNewsToLine = ({ checkId }) => {
      const entry = entryOf.get(checkId);
      return writing.has(checkId) || entry.state === "reassigned" || entry.document !== document;
    };
    // A line was written for the ids that the blocks below it still have.
    const changed = tests.some(isNewsToLine)
      || Boolean(line?.meta) && line.meta.tests !== hashTestSet(tests.map(({ checkId }) => entryOf.get(checkId).block.meta.checkId));
    if (line?.edited) {
      if (changed) update.notices.push(document.name);
    } else if (!line?.text || line.placeholder || changed || force) {
      update.lines.push({
        id: `D${update.lines.length + 1}`,
        name: document?.name ?? null,
        readWhen: line?.text && !line.placeholder ? line.text : null,
        tests,
      });
    }
  }
  return update;
}

/** Lower case, because two names that differ only in case are one file on macOS and Windows. */
function asFileName(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\.md$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_NAME_LENGTH)
    .replace(/^-+|-+$/g, "");
}

function unusedName(wanted, taken) {
  let name = wanted;
  for (let number = 2; taken.has(name); number += 1) name = `${wanted}-${number}`;
  return name;
}

/** What renders the block of a test after the update: written by the agent, kept under the test's new name, or as it was. */
function blockRenderer(entries, { update, written }) {
  const blocks = new Map(entries.map(({ test, block }) => [test.checkId, block]));
  const kept = new Set(checkIdsOf([...update.keep, ...update.renamed]));
  const writing = new Set(checkIdsOf(update.write));
  return test => {
    const block = blocks.get(test.checkId);
    if (writing.has(test.checkId)) return renderBlock(test, written.get(test.checkId));
    // The recorded wording stays the agent's, so an edited block still counts as edited.
    return kept.has(test.checkId) ? renderBlock(test, { body: block.body, text: block.meta.text }) : block.raw;
  };
}

/** The segments of one document after the update: a person's texts, and the blocks of its `tests` only. `testOf` has the test of a block by the id the block carries. */
function updateBlocks(document, tests, { testOf, render }) {
  const wanted = new Set(checkIdsOf(tests));
  let segments = document.segments
    .map(segment => ({ ...segment, test: testOf.get(segment.meta?.checkId) }))
    .filter(({ kind, test }) => kind !== "block" || wanted.has(test?.checkId))
    .map(segment => (segment.test ? { ...segment, raw: render(segment.test) } : segment));
  const present = new Set(segments.map(({ test }) => test?.checkId));
  for (const test of tests) {
    if (present.has(test.checkId)) continue;
    const added = { kind: "block", test, raw: render(test) };
    const neighbour = segments.findLastIndex(segment => segment.test?.describe === test.describe);
    const place = neighbour === -1 ? segments.length : neighbour + 1;
    segments = [
      ...segments.slice(0, place).map((segment, index) => (index === place - 1 ? { ...segment, raw: `${segment.raw.trimEnd()}\n\n` } : segment)),
      added,
      ...segments.slice(place),
    ];
  }
  return segments;
}

function toMarkdown(segments) {
  return `${segments.map(segment => segment.raw).join("").trimEnd()}\n`;
}

/**
 * The folder after an update. `written` holds the agent's body for every test in
 * `update.write`, and `heads` its answer for every document in `update.lines`.
 *
 * A document whose last test is gone is deleted, unless a person wrote
 * something in it.
 *
 * @param {ReturnType<typeof compareSpecDocs>} comparison
 * @param {{ page: string, update: ReturnType<typeof planSpecDocUpdate>,
 *           written: Map<string, { body: string, placeholder?: boolean }>,
 *           heads: Map<string, { name?: string | null, readWhen: string, placeholder?: boolean }> }} change
 * @returns {{ files: SpecDocFile[], deleted: string[], names: Map<string, string> }} `names` has the file name of every document in `update.lines`, by its id
 */
export function applySpecDocUpdate({ files, entries }, { page, update, written, heads }) {
  const testOf = new Map(entries.filter(({ block }) => block).map(({ block, test }) => [block.meta.checkId, test]));
  const places = new Map(update.places.filter(place => place.document).map(place => [place.document.name, place]));
  const lines = new Map(update.lines.map(line => [line.name, heads.get(line.id)]));
  const touched = new Set(checkIdsOf([...update.write, ...update.keep, ...update.renamed, ...update.remove]));
  const render = blockRenderer(entries, { update, written });
  const result = { files: [], deleted: [], names: new Map(update.lines.map(line => [line.id, line.name])) };

  for (const file of files) {
    const { document, tests } = places.get(file.name) ?? {};
    const isTouched = Boolean(document) && (lines.has(file.name) || update.notices.includes(file.name)
      || document.blocks.some(({ meta }) => touched.has((testOf.get(meta.checkId) ?? meta).checkId)));
    if (!isTouched) {
      result.files.push(file);
      continue;
    }
    const segments = updateBlocks(document, tests, { testOf, render });
    if (tests.length === 0) {
      if (!document.readWhen.edited && isGeneratedText(segments, page)) result.deleted.push(file.name);
      else result.files.push({ name: file.name, markdown: toMarkdown(segments) });
      continue;
    }
    const line = lines.get(file.name)
      // A sentence that stays keeps its fingerprint, so one a person edited still counts as edited.
      ?? { readWhen: document.readWhen.text, text: document.readWhen.meta?.text ?? "" };
    result.files.push({ name: file.name, markdown: toMarkdown(replaceReadWhen(segments, line, checkIdsOf(tests))) });
  }

  const taken = new Set(result.files.map(file => file.name.toLowerCase()));
  for (const { id, name: existing, tests } of update.lines) {
    if (existing !== null) continue;
    const head = heads.get(id);
    const name = unusedName(asFileName(head.name) || asFileName(tests[0].scenarioId) || "tests", taken);
    taken.add(name);
    result.names.set(id, name);
    const blocks = tests.map(render);
    const markdown = renderNewDocument({ name, page, line: head, checkIds: checkIdsOf(tests), blocks });
    result.files.push({ name, markdown: `${markdown.trimEnd()}\n` });
  }
  // A new document may have the name of one that is gone.
  return { ...result, deleted: result.deleted.filter(name => !result.files.some(file => file.name === name)) };
}

/** Refuse edits that no update can repair on its own. */
export function assertSpecDocsReadable({ problems }, { path }) {
  if (problems.length === 0) return;
  throw new UsageError(
    `The spec documents in ${path} cannot be used:\n${problems.map(problem => `  - ${problem}`).join("\n")}`,
    { hint: "Fix the lines above, or delete the block and run `spec-doc` to have it written again." }
  );
}

/** A line nobody checked against the tests it stands above would hide them without a word. */
function readWhenProblem({ name, readWhen, blocks }) {
  if (!readWhen.text) return `${name}.md (has no \`Read when\` line)`;
  const isCurrent = readWhen.edited || readWhen.meta.tests === hashTestSet(blocks.map(block => block.meta.checkId));
  return isCurrent ? null : `${name}.md (its \`Read when\` line was written for other tests than it holds now)`;
}

/**
 * The documents `judge` may use: present, well-formed, and written from the
 * tests as they are now. Judging an older wording would report a verdict on a
 * check nobody has any more.
 *
 * @param {SpecDocFile[]} files
 * @param {DocTest[]} tests
 * @param {{ page: string, path: string }} where
 */
export function assertSpecDocsCurrent(files, tests, { page, path }) {
  const command = `npx playwright-spec-for-ai-agent spec-doc --page=${page}`;
  const comparison = compareSpecDocs(files, tests);
  if (comparison.documents.length === 0 && tests.length > 0) {
    throw new UsageError(`Page "${page}" has no spec documents: ${path}`, {
      hint: `Run: ${command}, review the files, then judge again.`,
    });
  }
  assertSpecDocsReadable(comparison, { path });
  const unfit = comparison.documents.map(readWhenProblem).filter(Boolean);
  const stale = [
    ...comparison.entries
      .filter(entry => entry.state !== "current")
      .map(({ test, state }) => `"${test.title}" (${STALE[state]})`),
    ...comparison.orphans.map(({ document, block }) => `${document.name}.md: "${block.title}" (its test no longer exists)`),
    ...unfit,
  ];
  if (stale.length > 0) {
    throw new UsageError(
      `The spec documents in ${path} do not match the tests:\n${stale.map(line => `  - ${line}`).join("\n")}`,
      {
        hint: `Run: ${command}, review the change, then judge again.${unfit.length ? " A `Read when` line you write yourself is used as it is." : ""}`,
      }
    );
  }
  return comparison;
}

/**
 * What decides whether a test fits an account: its document's line and the
 * precondition it starts from.
 *
 * @param {ReturnType<typeof compareSpecDocs>} comparison one that `assertSpecDocsCurrent` accepted
 * @returns {SituationDocument[]}
 */
export function listDocuments({ documents, entries }) {
  const testById = new Map(entries.map(({ test }) => [test.checkId, test]));
  return documents.map(({ name, readWhen, blocks }) => ({
    name,
    readWhen: readWhen.text,
    tests: blocks.map(({ meta, body }) => {
      const { checkId, scenarioId, title, context } = testById.get(meta.checkId);
      return { checkId, scenarioId, title, context, given: parseSections(body.split("\n")).given };
    }),
  }));
}

/**
 * What an agent and a report read: the blocks, without the comments that tie
 * them to their tests. Notes outside the blocks are for people and stay out.
 *
 * @param {SpecDocFile[]} files
 * @param {string[] | null} checkIds only these blocks; null for all of them
 */
export function renderRunCopy(files, checkIds = null) {
  return readDocuments(files)
    .flatMap(document => document.blocks)
    .filter(block => block.meta && (checkIds === null || checkIds.includes(block.meta.checkId)))
    .map(renderBlockCopy)
    .join("\n");
}

/** All documents in one text: each name and `Read when` line, then its blocks. */
export function renderDocumentsCopy(files) {
  return readDocuments(files)
    .map(({ name, readWhen, blocks }) => `## ${name}\nRead when: ${readWhen.text}\n\n${blocks.map(renderBlockCopy).join("\n")}`)
    .join("\n");
}

/** The tests whose block still holds the runner's placeholder, because the agent wrote nothing for them. */
export function unwrittenCheckIds(files) {
  return readDocuments(files)
    .flatMap(document => document.blocks)
    .filter(block => block.meta?.placeholder && !block.edited)
    .map(block => block.meta.checkId);
}

/** Changes when something the judge reads changes, and not when a formatter went over it. Null when no file is a document. */
export function hashSpecDocs(files) {
  const text = plainText(renderDocumentsCopy(files));
  return text ? hashText(text) : null;
}
