#!/usr/bin/env node
/**
 * Writes the page's spec document: one Given/When/Then/Never block per test.
 *
 * Only tests with no block, or whose test changed since, go to the agent. A
 * block a person edited is never overwritten without `--on-conflict`.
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
import { SPEC_READER_VERSION } from "./spec-annotation-reader.mjs";
import { buildGwtPromptSpec } from "./abstract-ai-payload.mjs";
import { prepareAdapter, runAgentAsync } from "./ai-agent-adapter.mjs";
import { normalizeAbstractAiResult } from "./normalize-abstracted-spec.mjs";
import { loadSpecSourceFiles } from "./qa-spec-artifacts.mjs";
import {
  applySpecDocUpdate,
  assertSpecDocReadable,
  compareSpecDoc,
  currentDocTests,
  narrowSpecTo,
  ON_CONFLICT_VALUES,
  planSpecDocUpdate,
  renderRunCopy,
} from "./qa-spec-doc.mjs";
import { renderLiveSpecMarkdown } from "./qa-spec-live-artifact.mjs";
import {
  artifactPaths,
  ensureProjectConfig,
  parsePageArg,
  resolveSpecDir,
  resolveSpecDocPath,
} from "./page-qa-paths.mjs";

const HERMES_MAX_TURNS_ABSTRACT = 2;

/**
 * Bump whenever {@link buildAbstractHermesQuery} changes what it asks for. The
 * audit records it. A new revision does not rewrite blocks already in the
 * document: a person has reviewed those.
 */
export const ABSTRACT_PROMPT_REV = "5.0.0";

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
    "Use semantic intent for non-deterministic live data: generalize literals/counts/labels/dates.",
    "Example: prefer '문서를 확인한다' over exact mock literal like '세금계산서를 확인한다'.",
    "Given must state scenario + context, When must state action/review mode, Then must state pass condition.",
    "Given describes only what is already true when the page loads. Every check starts from a freshly loaded page, so any step needed to reach the state under test (opening a dialog, entering a flow) is an action and belongs in When. A Given that assumes a dialog is 'already open' leaves nobody to open it.",
    "Include every test title exactly once, verbatim, in its heading. Never invent a test.",
    "",
    "## Never (mandatory, one per block)",
    "Every block MUST end with a `Never:` line naming the concrete observation that",
    "makes this check FAIL — the falsifiable half. A block that only says what should",
    "happen is confirmable by anything and will be rejected.",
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
    "## Response",
    '{ "livePlan": "<markdown string>" }',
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

function assertNoConflicts(conflicts, docPath) {
  if (conflicts.length === 0) return;
  throw new UsageError(
    `${docPath} has ${conflicts.length} edited block(s) that this run would replace:\n${conflicts
      .map(({ title, reason }) => `  - "${title}": ${reason}`)
      .join("\n")}`,
    {
      hint: "Nothing was written. Pass --on-conflict=keep to keep the edited sentences as reviewed, or --on-conflict=rewrite to have them written again.",
    }
  );
}

/** One agent call for the blocks that need writing, tied back to their tests. */
async function writeBlocks({ query, inputSpec, paths }) {
  const adapter = await prepareAdapter();
  const raw = await runAgentAsync(query, HERMES_MAX_TURNS_ABSTRACT, {
    paths: {
      hermesAbstractQuery: paths.hermesAbstractQuery,
      hermesAbstractRawOutput: paths.hermesAbstractRawOutput,
    },
    requiredKeys: ["livePlan"],
    mode: "text-only",
  });
  const normalized = normalizeAbstractAiResult(inputSpec, raw);
  if (!normalized.livePlan) {
    throw new AgentOutputError("The abstraction agent returned an empty livePlan.", {
      hint: "The spec document was not changed. Run the command again.",
    });
  }
  return {
    normalized,
    adapterName: adapter.name,
    agentMeta: raw?.agentMeta ?? null,
    written: new Map(normalized.blocks.map(block => [block.identity, block])),
  };
}

export async function run(argv) {
  await ensureProjectConfig(argv);
  const page = parsePageArg(argv);
  const dryRun = hasFlag(argv, "--dry-run");
  const force = hasFlag(argv, "--force");
  const onConflict = parseOnConflict(argv);
  const paths = artifactPaths(page);
  const docPath = resolveSpecDocPath(page);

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
  const existing = existsSync(docPath) ? readFileSync(docPath, "utf8") : null;
  const comparison = compareSpecDoc(existing, tests);
  assertSpecDocReadable(comparison, { path: docPath });
  const update = planSpecDocUpdate(comparison, { onConflict, force });
  assertNoConflicts(update.conflicts, docPath);

  const pendingSpec = narrowSpecTo(inputSpec, update.write.map(test => test.checkId));
  const query = buildAbstractHermesQuery({
    task: "abstract-qa-spec-gwt",
    page,
    rulesVersion: SPEC_READER_VERSION,
    specDefinition: buildGwtPromptSpec(pendingSpec, sources),
  });

  if (dryRun) {
    writeFileSync(paths.hermesAbstractQuery, query);
    console.log(`Dry run — query written: ${paths.hermesAbstractQuery}`);
    console.log(`Blocks to write: ${update.write.length} of ${tests.length}`);
    console.log(`Query size: ~${Math.round(query.length / 4)} tokens (est.)`);
    return;
  }

  const result = update.write.length
    ? await writeBlocks({ query, inputSpec: pendingSpec, paths })
    : null;
  const document = applySpecDocUpdate(existing, {
    page,
    tests,
    update,
    written: result?.written ?? new Map(),
  });
  if (document !== existing) writeFileSync(docPath, document);

  const now = new Date().toISOString();
  const spec = withSchema(
    {
      ...(result?.normalized.spec ?? inputSpec),
      ...(result ? { scenarios: inputSpec.scenarios } : {}),
      sourceHash: inputHash,
      promptRev: ABSTRACT_PROMPT_REV,
    },
    "qa-spec"
  );
  writeFileSync(paths.specLiveJson, `${JSON.stringify(spec, null, 2)}\n`);
  writeFileSync(
    paths.specLiveMd,
    renderLiveSpecMarkdown({ spec, page, gwtBody: renderRunCopy(document) })
  );
  writeAudit(paths, {
    ...(result ? result.normalized.audit : readExistingAudit(paths)),
    generatedAt: now,
    reused: !result,
    promptRev: ABSTRACT_PROMPT_REV,
    sourceHash: inputHash,
    ...(result ? { adapter: result.adapterName, agentMeta: result.agentMeta } : {}),
    document: docPath,
    written: update.write.map(test => test.title),
    kept: update.keep.map(test => test.title),
    removed: update.remove.map(block => block.title),
  });

  console.log(`Spec document: ${docPath}`);
  console.log(
    `Blocks: ${update.write.length} written, ${update.keep.length} kept as edited, ${update.remove.length} removed, ${tests.length} total`
  );
  for (const block of update.remove) console.log(`  - removed: ${block.title}`);
  if (!result) {
    console.log("Every block to keep is up to date — no agent call. Use --force to write them again.");
    return;
  }
  const { coverage, repairs } = result.normalized.audit;
  console.log(`Coverage: ${coverage.addressed}/${coverage.planned} requested blocks came back`);
  for (const repair of repairs) {
    console.warn(`  ! not written: ${repair.title} — a placeholder stands in; the next run asks again`);
  }
  console.log("Review the document and commit it: `judge` judges against it.");
}

const isDirectRun =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectRun) runMain(() => run(process.argv.slice(2)));
