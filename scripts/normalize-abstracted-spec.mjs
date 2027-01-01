/**
 * Validate (and where safe, repair) the agent's Given/When/Then livePlan
 * against the spec it was generated from.
 *
 * Two violation classes, two deliberate responses:
 *
 * - REPAIR — a planned test the plan never mentions. The spec is the authority
 *   on what must be checked, so the missing test is appended as a
 *   `manual_review` placeholder. Dropping it instead would let a silent
 *   coverage hole read as a green run.
 * - REJECT (AgentOutputError) — an invented test title, an empty Given/When/Then
 *   section, or a scenario with no `Never:` line. Each means the model was not
 *   working from this spec, or wrote a scenario nothing can falsify. A plan we
 *   cannot trust is worse than no plan: without it the markdown falls back to
 *   the rule-based GWT, which at least matches the spec.
 */
import { AgentOutputError } from "./errors.mjs";
import { checkIdentity } from "./spec-annotation-reader.mjs";
import { isLiveSkippedTest } from "./spec-live-filter.mjs";

const HEADING_LINE = /^#{1,6}\s+(.+?)\s*$/;
/**
 * A test block is `### <scenarioId> — <title>`, and only `###`. The judge counts
 * checks the same way, so treating every heading level as a block made a `##`
 * section header read as a test nobody planned.
 */
const TEST_BLOCK_LINE = /^###\s+(.+?)\s*$/;
const SECTION_LINE = /^(given|when|then|never)\s*:\s*(.*)$/i;
const BARE_SECTION_LINE = /^(given|when|then|never)\b\s*[-—]?\s*(.*)$/i;
const MUTATIONS_ZERO = /mutations\s*:\s*0/i;
const SECTIONS = ["given", "when", "then", "never"];

/** What a text says: bullets, emphasis, escapes and line breaks are the doing of a model or a formatter. */
export function plainText(text) {
  return text.replace(/^\s*[-*+]\s+/gm, "").replace(/[\\*`_]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Demote a scenario section heading to `##` before anything reads the plan.
 *
 * The prompt asks for `### <scenarioId> — <title>` per test, and models
 * sometimes add a `### <scenarioId>` section header above the group. Left as
 * `###` it is read as a test block: the validator rejects the whole plan as an
 * invented test, and the judge — which enumerates checks by `###` — would count
 * a section as a check nobody planned.
 */
function demoteScenarioHeadings(livePlan, spec) {
  const ids = (spec?.scenarios ?? [])
    .map(scenario => scenario.scenarioId)
    .filter(Boolean);
  if (ids.length === 0) return livePlan;

  return livePlan
    .split("\n")
    .map(line => {
      const heading = /^###\s+(.+?)\s*$/.exec(line);
      if (!heading) return line;
      const text = heading[1];
      // A test block is `<scenarioId> — <title>`; a section header is the id
      // alone, optionally with a bracketed note like `[always-run]`.
      const isSection = ids.some(
        id => text === id || new RegExp(`^${id}\\s*(?:\\[[^\\]]*\\])?$`).test(text)
      );
      return isSection ? `## ${text}` : line;
    })
    .join("\n");
}

function splitBlocks(livePlan) {
  const blocks = [];
  let current = null;

  for (const line of livePlan.split("\n")) {
    const heading = TEST_BLOCK_LINE.exec(line);
    if (heading) {
      current = { heading: heading[1].trim(), lines: [] };
      blocks.push(current);
      continue;
    }
    // A group heading of the agent's belongs to no test, nor does the text under it.
    if (/^#{1,2}\s/.test(line)) current = null;
    current?.lines.push(line);
  }

  return blocks;
}

/**
 * What tells the section that a line starts, for the lines of one test. A wrapped
 * sentence may go on with "when …". So once a section has its colon, one without
 * only counts with a capital letter, and when no line has the same word with a colon.
 */
function createSectionMatcher(lines) {
  const withColon = new Set(lines.flatMap(line => SECTION_LINE.exec(plainText(line))?.[1].toLowerCase() ?? []));
  return text => {
    const bare = BARE_SECTION_LINE.exec(text);
    const goesOn = withColon.size > 0 && (/^[a-z]/.test(text) || withColon.has(bare?.[1].toLowerCase()));
    return SECTION_LINE.exec(text) ?? (goesOn ? null : bare);
  };
}

/** The text with a blank line before every section, because a formatter joins lines that nothing keeps apart. */
export function separateSections(text) {
  const lines = text.trim().split(/\r?\n/);
  const matchSection = createSectionMatcher(lines);
  return lines
    .flatMap((line, index) => (index > 0 && lines[index - 1].trim() && matchSection(plainText(line)) ? ["", line] : [line]))
    .join("\n");
}

/** Section text spans its own line plus every following non-section line. */
export function parseSections(lines) {
  const collected = { given: [], when: [], then: [], never: [] };
  const matchSection = createSectionMatcher(lines);
  let current = null;

  for (const raw of lines) {
    const line = plainText(raw);
    if (!line) continue;
    const match = matchSection(line);
    if (match) {
      current = match[1].toLowerCase();
      if (match[2].trim()) collected[current].push(match[2].trim());
      continue;
    }
    if (current) collected[current].push(line);
  }

  return Object.fromEntries(
    SECTIONS.map(name => [name, collected[name].join(" ").trim()])
  );
}

/** Every test the judge is expected to reach on live staging. */
export function plannedLiveTests(spec) {
  const planned = [];

  for (const scenario of spec?.scenarios ?? []) {
    if (scenario.liveSkip) continue;
    for (const test of scenario.tests ?? []) {
      if (isLiveSkippedTest(test)) continue;
      planned.push({
        scenarioId: scenario.scenarioId,
        title: test.title,
        identity: checkIdentity(scenario, test),
        checkId: test.checkId ?? null,
        policy: test.livePolicyAnnotation ?? null,
      });
    }
  }

  return planned;
}

/** Whole words only: INACTIVE does not name ACTIVE. */
function hasWord(text, word) {
  return text.split(" ").some(part => part.replace(/^["'([]+|["')\],.:]+$/g, "") === plainText(word));
}

/**
 * The tests a heading may mean that is not in the form the prompt asks for:
 * those with the longest title in it, of the scenario it names, if it names one.
 */
function findInHeading(words, planned) {
  const titled = planned
    .map(test => ({ test, title: plainText(test.title) }))
    .filter(({ title }) => title && words.includes(title))
    .toSorted((a, b) => b.title.length - a.title.length);
  const longest = titled.filter(({ title }) => title.length === titled[0].title.length).map(({ test }) => test);
  const rest = words.replace(titled[0]?.title ?? "", " ");
  const namesScenario = ({ scenarioId }) => hasWord(rest, scenarioId);
  return planned.some(namesScenario) ? longest.filter(namesScenario) : longest;
}

/**
 * The planned test a heading stands for, null when it is invented. Several may
 * fit when two files plan the same title; the first one without a block gets it.
 *
 * `addressed` holds the planned entries themselves, not their titles: the same
 * check is legitimately planned once per account state, so keying on the title
 * rejected a correct plan as a duplicate.
 */
function matchPlannedTest(heading, planned, addressed) {
  const words = plainText(heading);
  const named = planned.filter(test => words === plainText(`${test.scenarioId} — ${test.title}`));
  const candidates = named.length > 0 ? named : findInHeading(words, planned);
  return candidates.find(test => !addressed.has(test)) ?? candidates[0] ?? null;
}

const PLACEHOLDER_BODY = [
  "Given: the abstraction pass produced no plan for this test",
  "When: the judge reaches this check",
  "Then: report manual_review — this check was never planned",
  "Never: report pass for a check nobody planned; mutations: 0",
].join("\n");

function placeholderBlock(test) {
  return `### ${test.scenarioId} — ${test.title}\n${PLACEHOLDER_BODY}\n`;
}

function rejectPlan(problems) {
  throw new AgentOutputError(
    `The abstraction agent returned an unusable livePlan:\n${problems
      .map(problem => `  - ${problem}`)
      .join("\n")}`,
    {
      hint: "Nothing was written. Run `spec-doc` again; the raw agent output is next to the artifacts. A plan that invents tests or omits the `Never:` line cannot be falsified.",
    }
  );
}

/**
 * The agent's name and `Read when` line for every document it was asked about.
 * A document without a line is read `always`: its tests are judged instead of
 * left out, and the next run asks again.
 *
 * @param {Array<{ id: string }>} lines
 * @param {any} raw parsed agent output (`{ documents: [{ id, name, readWhen }] }`)
 * @returns {Map<string, { name: string | null, readWhen: string, placeholder?: boolean }>}
 */
export function normalizeDocumentHeads(lines, raw) {
  const answers = Array.isArray(raw?.documents) ? raw.documents : [];
  return new Map(lines.map(({ id }) => {
    const answer = answers.find(entry => entry?.id === id);
    const name = typeof answer?.name === "string" ? answer.name : null;
    const readWhen = typeof answer?.readWhen === "string"
      ? answer.readWhen.replace(/\s+/g, " ").trim().replace(/^Read when:\s*/i, "")
      : "";
    return [id, readWhen ? { name, readWhen } : { name, readWhen: "always", placeholder: true }];
  }));
}

/**
 * @param {object} inputSpec rule-abstracted spec the plan was generated from
 * @param {object} raw parsed agent output (`{ livePlan }` plus adapter stamps)
 */
export function normalizeAbstractAiResult(inputSpec, raw) {
  const rawPlan = typeof raw?.livePlan === "string" ? raw.livePlan.trim() : "";
  const livePlan = rawPlan ? demoteScenarioHeadings(rawPlan, inputSpec) : "";
  const model =
    raw?.agentMeta?.model ?? process.env.HERMES_INFERENCE_MODEL?.trim() ?? null;
  const planned = plannedLiveTests(inputSpec);

  const problems = [];
  const repairs = [];
  const blocks = [];
  const addressed = new Set();

  for (const block of livePlan ? splitBlocks(livePlan) : []) {
    const test = matchPlannedTest(block.heading, planned, addressed);
    if (!test) {
      problems.push(
        `invented scenario not present in the spec: "${block.heading}"`
      );
      continue;
    }
    if (addressed.has(test)) {
      problems.push(
        `test planned more than once: "${test.scenarioId} — ${test.title}"`
      );
      continue;
    }
    addressed.add(test);
    blocks.push({ identity: test.identity, body: block.lines.join("\n").trim() });

    const sections = parseSections(block.lines);
    if (/^skip(?:ped)?[.!]?$/i.test(sections.then)) {
      problems.push(`executable test "${test.title}" replaces its expected outcome with skip`);
    }
    for (const name of SECTIONS) {
      if (sections[name]) continue;
      problems.push(
        name === "never"
          ? `"${test.title}" has no \`Never:\` clause — nothing about it can fail`
          : `"${test.title}" has an empty ${name} section`
      );
    }
    if (
      test.policy === "readonly" &&
      !MUTATIONS_ZERO.test(block.lines.join("\n"))
    ) {
      problems.push(
        `"${test.title}" is @qa-live-policy: readonly but states no \`mutations: 0\` expectation`
      );
    }
  }

  if (problems.length > 0) rejectPlan(problems);

  const missing = planned.filter(test => !addressed.has(test));
  let repairedPlan = livePlan;
  if (livePlan && missing.length > 0) {
    repairedPlan = `${livePlan}\n\n${missing.map(placeholderBlock).join("\n")}`;
    for (const test of missing) {
      blocks.push({ identity: test.identity, body: PLACEHOLDER_BODY, placeholder: true });
      repairs.push({
        kind: "missing-test",
        checkId: test.checkId,
        title: test.title,
        detail: "not covered by the agent plan; appended as manual_review",
      });
    }
  }

  const now = new Date().toISOString();

  return {
    ok: true,
    livePlan: repairedPlan || null,
    // One entry per planned test, tied to it by check identity.
    blocks,
    spec: {
      ...inputSpec,
      abstraction: {
        ...(inputSpec.abstraction ?? {}),
        rulesVersion: inputSpec.abstraction?.rulesVersion,
        aiAppliedAt: now,
        stage: repairedPlan ? "rules+ai-gwt" : "rules",
        aiModel: model,
      },
    },
    audit: {
      generatedAt: now,
      livePlanChars: repairedPlan.length,
      coverage: {
        planned: planned.length,
        addressed: addressed.size,
        missing: missing.map(test => test.title),
      },
      repairs,
    },
  };
}
