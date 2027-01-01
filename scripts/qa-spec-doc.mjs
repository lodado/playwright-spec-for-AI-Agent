/**
 * One spec document: a committed Markdown file with the tests of one situation.
 *
 * Its `Read when` line says which account or data it is for, and every test has
 * one Given/When/Then/Never block. `spec-doc` writes it and a person reviews it.
 * qa-spec-doc-set.mjs handles the folder of documents a page has.
 *
 * Every block carries two fingerprints. `test` is the test it was written from,
 * so an edited test is noticed. `text` is the wording the agent wrote, so a
 * sentence a person changed is never overwritten without asking. The `Read when`
 * line carries the same pair.
 *
 * The files are committed, so a formatter goes over them: blank lines, wrapped
 * lines and escaped characters change nothing here.
 *
 * Nothing here reads or writes a file.
 */
import { parseSections, plainText, separateSections } from "./normalize-abstracted-spec.mjs";
import { buildBrowseChecklist, extractTestBlocks } from "./spec-annotation-reader.mjs";
import { hashJson, hashText } from "./spec-hash.mjs";

const META_LINE = /^<!-- qa-spec (\{.*\}) -->\s*$/;
const POLICY_LINE = /^Policy:\s+(.+?)\s+·\s+Source:\s+(.+)$/m;
const READ_WHEN_META = /^<!-- qa-spec-doc (\{.*\}) -->\s*$/;
/** Also in bold or as a list item, because a person may write it so. */
const READ_WHEN_LINE = /^(?:[-*+]\s+)?(?:\*\*|__)?Read when(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/i;
const SECTIONS = ["given", "when", "then", "never"];
const MUTATIONS_ZERO = /mutations\s*:\s*0/i;

/**
 * @typedef {{ checkId: string, scenarioId: string, context: string[], title: string, policy: string, sourceFile: string,
 *             testHash: string, describe: string }} DocTest `describe` tells the top-level describes of a page apart
 */

/** @typedef {{ name: string, markdown: string }} SpecDocFile one `<name>.md` of the page's document folder */

/** A text whatever its spaces and line breaks. */
function collapse(text) {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * The tests the documents have to cover, each with the fingerprint of everything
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
    .flatMap(scenario => scenario.tests);

  return buildBrowseChecklist(spec).map((check, index) => {
    const policy = annotations[index].livePolicyAnnotation ?? check.liveRunPolicy;
    const context = check.context ?? [];
    return {
      checkId: check.checkId,
      scenarioId: check.scenarioId,
      context,
      title: check.title,
      policy,
      sourceFile: check.sourceFile,
      testHash: hashJson({
        title: check.title,
        context,
        policy,
        liveRunPolicy: check.liveRunPolicy,
        alwaysRun: check.alwaysRun,
        fixtures: check.liveRunPolicy === "executable-interaction" ? (check.fixtures ?? {}) : {},
        body: collapse(testBody(sources, check)),
      }),
      describe: hashText(`${check.sourceFile}\n${context[0] ?? ""}`),
    };
  });
}

/** The Playwright body of one test, "" when its file is not among the sources. */
export function testBody(sources, { sourceFile, title }) {
  const source = sources?.[sourceFile];
  if (!source) return "";
  return extractTestBlocks(source).find(block => block.title === title)?.body ?? "";
}

function headingOf({ scenarioId, title }) {
  return collapse(`${scenarioId} — ${title}`);
}

function textHash(text) {
  return hashText(plainText(text));
}

/** Names the tests a `Read when` line was written for, in no order. */
export function hashTestSet(checkIds) {
  return hashJson([...checkIds].sort());
}

export function renderBlock(test, { body, text = textHash(body), placeholder = false }) {
  const meta = { checkId: test.checkId, describe: test.describe, test: test.testHash, text, ...(placeholder ? { placeholder: true } : {}) };
  return [
    `### ${headingOf(test)}`,
    "",
    `<!-- qa-spec ${JSON.stringify(meta)} -->`,
    "",
    `Policy: ${test.policy} · Source: ${test.sourceFile}`,
    "",
    separateSections(body),
    "",
    "",
  ].join("\n");
}

function parseMeta(pattern, line) {
  const found = pattern.exec(line ?? "");
  if (!found) return null;
  try {
    return JSON.parse(found[1]);
  } catch {
    return null;
  }
}

function readBlock(raw) {
  const [headingLine, ...lines] = raw.split(/\r?\n/);
  const heading = headingLine.replace(/^###\s+/, "").trim();
  const separator = heading.indexOf(" — ");
  const meta = parseMeta(META_LINE, lines.findLast(line => META_LINE.test(line)));
  const text = lines.filter(line => !META_LINE.test(line)).join("\n");
  const [declared = "", policy = null, source = null] = POLICY_LINE.exec(text) ?? [];
  const body = text.replace(declared, "").trim();
  return {
    heading,
    scenarioId: separator === -1 ? "" : heading.slice(0, separator),
    title: separator === -1 ? heading : heading.slice(separator + 3),
    meta: typeof meta?.checkId === "string" ? meta : null,
    isTied: lines.some(line => line.startsWith("<!-- qa-spec ")),
    policy,
    source,
    body,
    edited: Boolean(meta) && textHash(body) !== meta.text,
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

/** A sentence wrapped over several lines goes on until a blank line, a heading, a quote or a comment. */
function continuesSentence(line) {
  return line.trim() !== "" && !/^(?:#|>|<!--)/.test(line);
}

/** The sentence of a `Read when` line that is bold as a whole, without the mark at its end that no other one opens. */
function withoutBoldEnd(text) {
  const mark = /(?:\*\*|__)$/.exec(text)?.[0];
  return mark && text.split(mark).length % 2 === 0 ? text.slice(0, -mark.length) : text;
}

/** Every `Read when` line of the text, with the lines of the file it takes up. */
function findReadWhenLines(raw) {
  const lines = raw.split("\n");
  const found = [];
  for (let index = 0; index < lines.length; index += 1) {
    const start = READ_WHEN_LINE.exec(lines[index].trimEnd());
    if (!start) continue;
    let end = index + 1;
    while (end < lines.length && continuesSentence(lines[end])) end += 1;
    const above = lines.slice(0, index).findLastIndex(line => line.trim() !== "");
    const meta = parseMeta(READ_WHEN_META, lines[above]);
    found.push({
      from: meta ? above : index,
      to: end,
      meta,
      text: withoutBoldEnd(collapse([start[1], ...lines.slice(index + 1, end)].join(" "))),
    });
    index = end - 1;
  }
  return found;
}

/**
 * A document read from its file. A `Read when` line with no fingerprint was
 * written by a person, so it counts as edited. A file with neither such a line
 * nor the block of a test is no document but somebody's notes.
 *
 * @param {SpecDocFile} file
 */
export function parseSpecDoc({ name, markdown }) {
  const segments = parseSegments(markdown);
  const blocks = segments.filter(segment => segment.kind === "block");
  const lines = segments.filter(segment => segment.kind === "text").flatMap(segment => findReadWhenLines(segment.raw));
  const { text = "", meta = null } = lines[0] ?? {};
  return {
    name,
    segments,
    blocks,
    isNotes: blocks.length === 0 || (lines.length === 0 && !blocks.some(block => block.isTied)),
    readWhen: {
      text,
      count: lines.length,
      edited: text !== "" && (!meta || textHash(text) !== meta.text),
      placeholder: Boolean(meta?.placeholder),
      meta,
    },
  };
}

function renderReadWhen({ readWhen, text = textHash(readWhen), placeholder = false }, checkIds) {
  const meta = { text, tests: hashTestSet(checkIds), ...(placeholder ? { placeholder: true } : {}) };
  return [`<!-- qa-spec-doc ${JSON.stringify(meta)} -->`, "", `Read when: ${readWhen}`];
}

const NOTE_LINES = page => [
  "> `judge` opens this document only when the `Read when` line fits the account it is signed in as. Then it judges the tests below.",
  "> Correct the line and the sentences, and commit them. A test's policy comes from its `@qa-live-policy`; change it there.",
  `> To put a test into another document, move its whole block and run \`npx playwright-spec-for-ai-agent spec-doc --page=${page}\`.`,
];

export function renderNewDocument({ name, page, line, checkIds, blocks }) {
  return [
    `# ${name}`,
    "",
    ...renderReadWhen(line, checkIds),
    "",
    ...NOTE_LINES(page),
    "",
    blocks.join(""),
  ].join("\n");
}

/** The segments with the `Read when` line replaced, or added above the first block when there is none. */
export function replaceReadWhen(segments, line, checkIds) {
  const rendered = renderReadWhen(line, checkIds);
  const index = segments.findIndex(segment => segment.kind === "text" && findReadWhenLines(segment.raw).length > 0);
  if (index !== -1) {
    const [{ from, to }] = findReadWhenLines(segments[index].raw);
    const lines = segments[index].raw.split("\n");
    return segments.with(index, { ...segments[index], raw: [...lines.slice(0, from), ...rendered, ...lines.slice(to)].join("\n") });
  }
  const added = `${rendered.join("\n")}\n\n`;
  const [first, ...rest] = segments;
  return first?.kind === "text"
    ? [{ ...first, raw: `${first.raw.trimEnd()}\n\n${added}` }, ...rest]
    : [{ kind: "text", raw: added }, ...segments];
}

/** Whether only text that `spec-doc` itself wrote is left, so the file says nothing of a person's. */
export function isGeneratedText(segments, page) {
  return segments.every(segment => {
    if (segment.kind !== "text") return false;
    const lines = segment.raw.split("\n");
    for (const { from, to } of findReadWhenLines(segment.raw).toReversed()) lines.splice(from, to - from);
    const text = collapse(lines.filter(line => !/^# /.test(line)).map(line => line.replace(/^> ?/, "")).join(" "));
    return NOTE_LINES(page).reduce((rest, line) => rest.replace(line.slice("> ".length), ""), text).trim() === "";
  });
}

/** What a heading says. Markdown takes a `#` at its end for decoration, so a formatter drops it. */
function headingText(heading) {
  return plainText(heading).replace(/\s#+$/, "");
}

/** What is wrong with a block that claims to be up to date with its test. */
export function blockProblems(test, block) {
  const problems = [];
  if (headingText(block.heading) !== headingText(headingOf(test))) {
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

/** What an agent and a report read of a block: no comment that ties it to its test, and no blank lines for a formatter. */
export function renderBlockCopy({ heading, policy, body }) {
  return `### ${heading}\nPolicy: ${policy}\n\n${body.replace(/\n(?:[ \t]*\n)+/g, "\n")}\n`;
}
