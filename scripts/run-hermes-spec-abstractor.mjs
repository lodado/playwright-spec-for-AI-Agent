#!/usr/bin/env node
/**
 * Writes the page's spec documents: one Given/When/Then/Never block per test, in
 * one document per situation, each with a line that says when to read it.
 *
 * Only tests with no block, or whose test changed since, go to the agent. A
 * block a person edited is never overwritten without `--on-conflict`, and an
 * edited `Read when` line never at all.
 *
 * Usage:
 *   npx playwright-spec-for-ai-agent abstract-ai --page=dashboard
 *   npx playwright-spec-for-ai-agent abstract-ai --page=dashboard --dry-run
 *   npx playwright-spec-for-ai-agent abstract-ai --page=dashboard --force
 *   npx playwright-spec-for-ai-agent abstract-ai --page=dashboard --on-conflict=keep
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readArtifact, withSchema } from "./artifact-schema.mjs";
import { AgentOutputError, runMain, UsageError } from "./errors.mjs";
import { hashSpecDefinition } from "./spec-hash.mjs";
import { narrowSpecTo, SPEC_READER_VERSION } from "./spec-annotation-reader.mjs";
import { buildDocumentsPayload, buildGwtPromptSpec } from "./abstract-ai-payload.mjs";
import { prepareAdapter, runAgentAsync } from "./ai-agent-adapter.mjs";
import { normalizeAbstractAiResult, normalizeDocumentHeads } from "./normalize-abstracted-spec.mjs";
import { loadSpecDocs, loadSpecSourceFiles, saveSpecDocs } from "./qa-spec-artifacts.mjs";
import { currentDocTests } from "./qa-spec-doc.mjs";
import {
  applySpecDocUpdate,
  assertSpecDocsReadable,
  compareSpecDocs,
  ON_CONFLICT_VALUES,
  planSpecDocUpdate,
  renderDocumentsCopy,
} from "./qa-spec-doc-set.mjs";
import { renderLiveSpecMarkdown } from "./qa-spec-live-artifact.mjs";
import {
  artifactPaths,
  ensureProjectConfig,
  parsePageArg,
  resolveSpecDir,
  resolveSpecDocsDir,
} from "./page-qa-paths.mjs";

const HERMES_MAX_TURNS_ABSTRACT = 2;

/**
 * Bump whenever {@link buildAbstractHermesQuery} changes what it asks for. The
 * audit records it. A new revision does not rewrite blocks already in the
 * documents: a person has reviewed those.
 */
export const ABSTRACT_PROMPT_REV = "6.0.0";

function hasFlag(argv, flag) {
  return argv.includes(flag);
}

export function buildAbstractHermesQuery(payload) {
  return [
    "You are a QA spec writer for live staging. CRITICAL: do not use any tools.",
    "Your final message must be ONLY one raw JSON object — no markdown fences, no prose.",
    "",
    "## Task",
    "Write livePlan as explicit Given/When/Then/Never markdown — one block per test in specDefinition.",
    "Each test carries `qaLivePolicy` from Playwright `@qa-live-policy`; use that value in When/Then behavior.",
    "Do not explain what policies mean. Just apply them.",
    "",
    "## The title is the claim, the code is reference",
    "You are given each test's title, live policy and Playwright body as `source`.",
    "- The title decides WHAT must be true. If the title claims more than the code checks, keep the title's claim.",
    "- Use the code only to resolve what the title leaves unclear: which control, which screen, which visible result.",
    "- Write what a user sees. Never mention test ids, selectors, element indexes or code.",
    "- Values that come from a mock (`page.route`, fixtures) do not exist on live: state the kind of value, not the literal.",
    "- The live policy outranks the code: never plan a step the policy forbids, even when the code performs it.",
    "- When the code waits longer than a default timeout for a result, say in Then how long the result may take.",
    "- Write the four sentences in the language of the test's title.",
    "A test whose scenario is `liveSkip`, or whose policy is blocked, is not run; state `skip`.",
    "",
    "Scenario/Test options you must apply:",
    "- `alwaysRun: true` -> scenario header must include `always-run`.",
    "- `liveSkip: true` -> scenario should be marked as skipped on live; tests under it should not be executable.",
    "- `fixtures` on a test -> the check uploads those named files; say so in Given. Scenario-level `fixtures` are defaults for its `safe-interaction` tests only; never write an upload into any other test's plan.",
    "- `qaLivePolicy` values: `readonly`, `safe-interaction`, `safe-interaction-no-confirm`, `mock-judgment`, `subscription-mutation`, `auth-mock`, `skip`.",
    "- `safe-interaction` authorizes the action named by the test, including declared fixture uploads. Plan that action and its observable outcome. Do not replace its expected outcome with `skip` just because the action writes data.",
    "- `safe-interaction-no-confirm` means the confirm/submit action is UNSAFE on live. When must open the flow and stop before it; Then may only assert what is observable up to that point, and must never instruct clicking confirm/OK/submit. Dismiss with Esc. The test still runs: Then is that observable state, never `skip`.",
    "- `context` on a test lists its enclosing describe titles, outermost first. An `as is:` entry is the precondition: restate it in Given (e.g. which document state is open) so the judge can tell a missing precondition from a defect.",
    "- For `subscription-mutation` / `auth-mock` / `skip`, Then should state `skip`.",
    "Given must state scenario + context, When must state action/review mode, Then must state pass condition.",
    "`Then` is the promise of the title: what a user gets, not which words are on the screen. CI compares the exact text with mocked data; live has other data, and its wording may change while the promise holds.",
    "- Name the meaning of a label and the kind of a value: 'the card says when the plan renews', never 'the card shows \"다음 결제일 2026-11-20\"'.",
    "- Keep what makes the promise one that can be broken: which information or control, where, and what it must agree with.",
    "Given describes only what is already true when the page loads. Every check starts from a freshly loaded page, so any step needed to reach the state under test (opening a dialog, entering a flow) is an action and belongs in When. A Given that assumes a dialog is 'already open' leaves nobody to open it.",
    "Include every test title exactly once, verbatim, in its heading. Never invent a test.",
    "",
    "## Never (mandatory, one per block)",
    "Every block MUST end with a `Never:` line naming the concrete observation that",
    "makes this check FAIL — the falsifiable half. A block that only says what should",
    "happen is confirmable by anything and will be rejected.",
    "Other wording or another value is never such an observation. A control that is missing, a value that is broken or empty, an error, or a screen that contradicts itself is.",
    "Bad: `Never: anything unexpected happens`.",
    "Good: `Never: the score area renders an error state or stays empty after load`.",
    "For `qaLivePolicy: readonly`, the block must also state the literal text",
    "`mutations: 0` — the run must write nothing (no POST/PUT/PATCH/DELETE, no",
    "create/delete/save/purchase action).",
    "",
    "## livePlan format",
    "Plain markdown. Per test, e.g.:",
    "### {scenarioId} — {title}",
    "Given: ...",
    "When: ...",
    "Then: ...",
    "Never: ...",
    "",
    "## Documents",
    "The blocks are kept in documents, one per situation an account or its data can be in. On live, the judge first reads only the `Read when` line of every document, and opens those that fit the account it is signed in as.",
    "`documents` in the payload lists the ones that need a line from you, each with all of its tests. For each one answer:",
    "- `readWhen`: one short sentence, in the language of its tests' titles: in which account or data situation does a reader need this document?",
    "  - Name only conditions a person can see on the live page or an account page: plan, subscription state, credits, language, data. A value that only comes from a mock is not a condition.",
    "  - Do not say what the tests check. \"Read this to check the upgrade button\" hides the document from an account whose button is missing.",
    "  - When its tests need different conditions, name them all: the reader skips the document only when none of them can hold.",
    "  - Write exactly `always` when its tests hold for every account.",
    "  - An entry that already has a `readWhen` keeps it word for word, unless it no longer fits the tests.",
    "- `name`, only when it is null: a short kebab-case file name in English that says the situation, for example `free` or `trial-over`.",
    "",
    "## Response",
    '{ "livePlan": "<markdown string>", "documents": [{ "id": "D1", "name": "<file name>", "readWhen": "<one sentence>" }] }',
    "`livePlan` is an empty string when `specDefinition` has no scenarios, and `documents` an empty list when the payload lists none.",
    "",
    "## Payload",
    JSON.stringify(payload, null, 2),
  ].join("\n");
}

function writeAudit(paths, audit) {
  writeFileSync(paths.abstractAuditJson, `${JSON.stringify(audit, null, 2)}\n`);
}

function readExistingAudit(paths) {
  if (!existsSync(paths.abstractAuditJson)) return {};
  try {
    return readArtifact(paths.abstractAuditJson);
  } catch {
    return {};
  }
}

function parseOnConflict(argv) {
  const arg = argv.find(item => item.startsWith("--on-conflict="));
  if (!arg) return null;
  const value = arg.slice("--on-conflict=".length).trim();
  if (ON_CONFLICT_VALUES.includes(value)) return value;
  throw new UsageError(`Unknown --on-conflict value: ${JSON.stringify(value)}.`, {
    hint: `Use one of: ${ON_CONFLICT_VALUES.join(", ")}.`,
  });
}

function assertNoConflicts(conflicts, docsDir) {
  if (conflicts.length === 0) return;
  const hints = [
    "Nothing was written.",
    conflicts.some(({ isGone }) => !isGone)
      && "Pass --on-conflict=keep to keep the edited sentences as reviewed, or --on-conflict=rewrite to have them written again.",
    conflicts.some(({ isGone }) => isGone)
      && "A block cannot stay without its test: copy the sentences you still need, delete the block and run the command again. Then correct the block of the test that took its place.",
  ];
  throw new UsageError(
    `${docsDir} has ${conflicts.length} edited block(s) that this run would replace:\n${conflicts
      .map(({ title, reason }) => `  - "${title}": ${reason}`)
      .join("\n")}`,
    { hint: hints.filter(Boolean).join(" ") }
  );
}

/** One agent call for the blocks and `Read when` lines that need writing, tied back to their tests and documents. */
async function askAgent({ query, pendingSpec, lines, paths }) {
  const adapter = await prepareAdapter();
  const asksForBlocks = pendingSpec.scenarios.length > 0;
  const raw = await runAgentAsync(query, HERMES_MAX_TURNS_ABSTRACT, {
    paths: {
      hermesAbstractQuery: paths.hermesAbstractQuery,
      hermesAbstractRawOutput: paths.hermesAbstractRawOutput,
    },
    requiredKeys: [asksForBlocks ? "livePlan" : "documents"],
    mode: "text-only",
  });
  const plan = asksForBlocks ? normalizeAbstractAiResult(pendingSpec, raw) : null;
  if (plan && !plan.livePlan) {
    throw new AgentOutputError("The abstraction agent returned an empty livePlan.", {
      hint: "The spec documents were not changed. Run the command again.",
    });
  }
  return {
    plan,
    written: new Map((plan?.blocks ?? []).map(block => [block.identity, block])),
    heads: normalizeDocumentHeads(lines, raw),
    adapterName: adapter.name,
    agentMeta: raw?.agentMeta ?? null,
  };
}

/** What a person has to look at after an update. */
function reportUpdate({ docsDir, files, tests, update, result, names, deleted }) {
  console.log(`Spec documents: ${docsDir}`);
  for (const { name, blocks, readWhen } of compareSpecDocs(files, tests).documents) {
    console.log(`  ${name}.md (${blocks.length}) — read when: ${readWhen.text}`);
  }
  for (const name of deleted) console.log(`  deleted: ${name}.md — its last test is gone`);
  const counts = [
    `${update.write.length} written`,
    `${update.keep.length} kept as edited`,
    ...(update.renamed.length ? [`${update.renamed.length} kept under a new spec file name`] : []),
    `${update.remove.length} removed`,
    `${tests.length} total`,
  ];
  console.log(`Blocks: ${counts.join(", ")}`);
  for (const block of update.remove) console.log(`  - removed: ${block.title}`);
  for (const { id, readWhen } of update.lines) {
    if (readWhen === null || result.heads.get(id).readWhen === readWhen) continue;
    console.warn(`  ! ${names.get(id)}.md has a new \`Read when\` line: check it. It was: ${readWhen}`);
  }
  for (const name of update.notices) {
    console.warn(`  ! the tests in ${name}.md changed and its \`Read when\` line, which somebody edited, did not: check that it still fits`);
  }
  for (const name of update.deserted) {
    console.warn(`  ! ${name}.md has no test any more, so nobody reads its \`Read when\` line, which somebody edited: take it over into the document that has the tests now, or delete the file`);
  }
  if (!result) {
    console.log("Everything to keep is up to date — no agent call. Use --force to write it again.");
    return;
  }
  if (result.plan) {
    const { coverage, repairs } = result.plan.audit;
    console.log(`Coverage: ${coverage.addressed}/${coverage.planned} requested blocks came back`);
    for (const repair of repairs) {
      console.warn(`  ! not written: ${repair.title} — a placeholder stands in; the next run asks again`);
    }
  }
  for (const { id } of update.lines) {
    if (!result.heads.get(id).placeholder) continue;
    console.warn(`  ! no \`Read when\` line came back for ${names.get(id)}.md — it is read always; the next run asks again`);
  }
  console.log("Review the documents and commit them: `judge` judges against them.");
}

export async function run(argv) {
  await ensureProjectConfig(argv);
  const page = parsePageArg(argv);
  const dryRun = hasFlag(argv, "--dry-run");
  const force = hasFlag(argv, "--force");
  const onConflict = parseOnConflict(argv);
  const paths = artifactPaths(page);
  const docsDir = resolveSpecDocsDir(page);

  mkdirSync(paths.outputDir, { recursive: true });

  if (!existsSync(paths.specJson)) {
    throw new UsageError(`Missing QA spec: ${paths.specJson}`, {
      hint: `Run \`npx playwright-spec-for-ai-agent spec --page=${page}\` first.`,
    });
  }

  const inputSpec = readArtifact(paths.specJson, { kind: "qa-spec" });
  const inputHash = hashSpecDefinition(inputSpec);
  const specDir = resolveSpecDir(page);
  if (!existsSync(specDir)) {
    throw new UsageError(`Missing spec directory: ${specDir}`, {
      hint: "Set paths.specDir in the config, or pass --spec-dir=<path>.",
    });
  }
  const sources = loadSpecSourceFiles(specDir);
  const tests = currentDocTests(inputSpec, sources);
  const existing = loadSpecDocs(docsDir);
  const comparison = compareSpecDocs(existing, tests);
  assertSpecDocsReadable(comparison, { path: docsDir });
  const update = planSpecDocUpdate(comparison, { onConflict, force });
  assertNoConflicts(update.conflicts, docsDir);

  const pendingSpec = narrowSpecTo(inputSpec, update.write.map(test => test.checkId));
  const query = buildAbstractHermesQuery({
    task: "abstract-qa-spec-gwt",
    page,
    rulesVersion: SPEC_READER_VERSION,
    specDefinition: buildGwtPromptSpec(pendingSpec, sources),
    documents: buildDocumentsPayload(comparison, update),
  });

  if (dryRun) {
    writeFileSync(paths.hermesAbstractQuery, query);
    console.log(`Dry run — query written: ${paths.hermesAbstractQuery}`);
    console.log(`Blocks to write: ${update.write.length} of ${tests.length}; \`Read when\` lines to write: ${update.lines.length}`);
    console.log(`Query size: ~${Math.round(query.length / 4)} tokens (est.)`);
    return;
  }

  const result = update.write.length || update.lines.length
    ? await askAgent({ query, pendingSpec, lines: update.lines, paths })
    : null;
  const { files, deleted, names } = applySpecDocUpdate(comparison, {
    page,
    update,
    written: result?.written ?? new Map(),
    heads: result?.heads ?? new Map(),
  });
  saveSpecDocs(docsDir, existing, { files, deleted });

  const now = new Date().toISOString();
  const spec = withSchema(
    {
      ...(result?.plan ? { ...result.plan.spec, scenarios: inputSpec.scenarios } : inputSpec),
      sourceHash: inputHash,
      promptRev: ABSTRACT_PROMPT_REV,
    },
    "qa-spec"
  );
  writeFileSync(paths.specLiveJson, `${JSON.stringify(spec, null, 2)}\n`);
  writeFileSync(
    paths.specLiveMd,
    renderLiveSpecMarkdown({ spec, page, gwtBody: renderDocumentsCopy(files) })
  );
  writeAudit(paths, {
    ...(result?.plan?.audit ?? readExistingAudit(paths)),
    generatedAt: now,
    reused: !result,
    promptRev: ABSTRACT_PROMPT_REV,
    sourceHash: inputHash,
    ...(result ? { adapter: result.adapterName, agentMeta: result.agentMeta } : {}),
    documents: { folder: docsDir, lines: [...names.values()], deleted },
    written: update.write.map(test => test.title),
    kept: update.keep.map(test => test.title),
    renamed: update.renamed.map(test => test.title),
    removed: update.remove.map(block => block.title),
  });
  reportUpdate({ docsDir, files, tests, update, result, names, deleted });
}

const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) runMain(() => run(process.argv.slice(2)));
