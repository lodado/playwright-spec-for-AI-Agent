/**
 * Verdict logic for the judge stage — the only place a "pass" is allowed to
 * survive.
 *
 * Rules can be tested against captured files without a browser, agent, or
 * network. The entry script handles orchestration.
 *
 * Every rule is a FLOOR: normalization may lower the agent's own verdict, never
 * raise it. An agent that says `fail` is believed; an agent that says `pass`
 * has to show its work.
 */
import { basename } from "node:path";

/** @typedef {"pass" | "manual_review" | "fail"} Status */
/** @typedef {import("type-fest").JsonValue} JsonValue */

export const CAUSES = [
  "PRODUCT_DEFECT",
  "SPEC_GAP",
  "ENVIRONMENT_DEFECT",
  "HARNESS_DEFECT",
  "NONE",
];

/**
 * Order in which a top-level cause is derived from the checks. PRODUCT_DEFECT
 * outranks ENVIRONMENT_DEFECT on purpose: one unreachable sub-page must not
 * quarantine (and so hide) four real product failures.
 */
const CAUSE_PRIORITY = [
  "PRODUCT_DEFECT",
  "ENVIRONMENT_DEFECT",
  "SPEC_GAP",
  "HARNESS_DEFECT",
];

const CHECK_RESULTS = new Set(["pass", "fail", "skip", "manual_review"]);
const STATUSES = new Set(["pass", "fail", "manual_review"]);
const DEFECTS = new Set(["PRODUCT_DEFECT", "HARNESS_DEFECT"]);
const SKIP_REASONS = new Set(["not-applicable", "blocked"]);
const CONFIDENCES = new Set(["high", "medium", "low"]);
const SEVERITY = { pass: 0, manual_review: 1, fail: 2 };

/** Live policies that let the agent write to the app under test. */
const MUTATING_POLICIES = new Set([
  "executable-interaction",
  "judgment-interaction-no-confirm",
]);

export const JUDGE_TURNS_MIN = 20;
export const JUDGE_TURNS_MAX = 150;

/**
 * @param {Status} a
 * @param {Status} b
 * @returns {Status}
 */
function worst(a, b) {
  return SEVERITY[a] >= SEVERITY[b] ? a : b;
}

function normalizeItem(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * An agent that cannot classify its own failure IS the defect, so an unknown or
 * missing cause on a non-pass check becomes HARNESS_DEFECT rather than a guess
 * at the product being broken. A passing check never carries a cause.
 */
export function normalizeCause(value, { result = "fail" } = {}) {
  const raw = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (result === "pass") return "NONE";
  if (result === "skip") return CAUSES.includes(raw) ? raw : "NONE";
  return CAUSES.includes(raw) && raw !== "NONE" ? raw : "HARNESS_DEFECT";
}

const RECORDING_KEYS = ["tracePath", "harPath", "videoPath"];
const CAPTURE_KEYS = ["screenshots", "ariaSnapshots"];

/**
 * Every file the runner captured for a run, with what it is. A run with several
 * AI sessions has one set of recordings per session.
 *
 * @returns {Array<{ kind: string, path: string }>}
 */
export function listRunnerFiles(runnerEvidence) {
  if (!runnerEvidence || typeof runnerEvidence !== "object") return [];
  const recordings = [runnerEvidence, ...(Array.isArray(runnerEvidence.sessions) ? runnerEvidence.sessions : [])]
    .flatMap(source => RECORDING_KEYS.map(kind => ({ kind, path: source?.[kind] })));
  const captures = CAPTURE_KEYS.flatMap(kind =>
    (Array.isArray(runnerEvidence[kind]) ? runnerEvidence[kind] : []).map(path => ({ kind, path }))
  );
  return [...recordings, ...captures].filter(({ path }) => typeof path === "string" && path.length > 0);
}

/**
 * The evidence record of a run from its sessions' evidence. One session keeps
 * its record as it is.
 */
export function mergeRunnerEvidence(evidences) {
  const recorded = evidences.filter(Boolean);
  if (recorded.length < 2) return recorded[0] ?? null;
  const all = key => recorded.flatMap(evidence => (Array.isArray(evidence[key]) ? evidence[key] : []));
  return {
    tracePath: null,
    harPath: null,
    videoPath: null,
    screenshots: all("screenshots"),
    ariaSnapshots: all("ariaSnapshots"),
    violations: all("violations"),
    checkpoints: all("checkpoints"),
    uploads: all("uploads"),
    sessions: recorded.map(({ tracePath = null, harPath = null, videoPath = null }) => ({ tracePath, harPath, videoPath })),
  };
}

/**
 * One browser served every session (a remote browser is rented for the whole
 * run), so its evidence arrives once, at the end. A session may cite only what
 * its own attempt captured or uploaded, not what another session or an attempt
 * that failed left behind. What the browser showed when it closed belongs to
 * the last session.
 *
 * @template {{ ownEvidence?: { checkpoints: any[], uploads: any[] } | null }} S
 * @param {S[]} sessions
 * @param {any} evidence
 * @returns {Array<S & { runnerEvidence: any }>}
 */
export function shareRunnerEvidence(sessions, evidence) {
  const filesOf = checkpoints => new Set((checkpoints ?? []).flatMap(checkpoint => checkpoint.evidenceRefs ?? []));
  const requested = filesOf(evidence.checkpoints);
  return sessions.map((session, index) => {
    const { checkpoints = [], uploads = [] } = session.ownEvidence ?? {};
    const own = filesOf(checkpoints);
    const isLast = index === sessions.length - 1;
    const only = files => (Array.isArray(files) ? files.filter(file => own.has(file) || (isLast && !requested.has(file))) : []);
    return {
      ...session,
      runnerEvidence: {
        ...evidence,
        screenshots: only(evidence.screenshots),
        ariaSnapshots: only(evidence.ariaSnapshots),
        checkpoints,
        uploads,
      },
    };
  });
}

/** Paths recorded by the runner for this run, never agent-supplied paths. */
export function collectEvidenceArtifacts(runnerEvidence) {
  return new Set(listRunnerFiles(runnerEvidence).map(({ path }) => path));
}

/** Resolve citations against this run's captures; prose alone is not evidence. */
function resolveEvidenceRefs(check, runnerEvidence, {
  ariaCache = new Map(),
  readText,
  fileExists,
} = {}) {
  const foreignCheckpoints = new Set((runnerEvidence?.checkpoints ?? [])
    .filter(checkpoint => checkpoint.checkId !== check?.checkId)
    .flatMap(checkpoint => checkpoint.evidenceRefs ?? []));
  const artifacts = [...collectEvidenceArtifacts(runnerEvidence)].filter(file => !foreignCheckpoints.has(file));
  const cited = new Set();
  const refs = Array.isArray(check?.evidenceRefs) ? check.evidenceRefs : [];
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref.trim()) continue;
    const value = ref.trim();
    const matches = artifacts.filter(file =>
      file === value || (value === basename(value) && basename(file) === value)
    );
    try {
      if (matches.length === 1 && fileExists(matches[0])) cited.add(matches[0]);
    } catch {
      // An unreadable capture cannot support a pass.
    }
  }
  if (cited.size) {
    // A checkpoint captures a screenshot and an ARIA snapshot together; the
    // review stage can read only the snapshot, so citing one cites both.
    for (const checkpoint of runnerEvidence?.checkpoints ?? []) {
      if (checkpoint.checkId !== check?.checkId) continue;
      const refs = checkpoint.evidenceRefs ?? [];
      if (!refs.some(ref => cited.has(ref))) continue;
      for (const ref of refs) {
        try {
          if (artifacts.includes(ref) && fileExists(ref)) cited.add(ref);
        } catch {
          // An unreadable capture cannot support a pass.
        }
      }
    }
    // A cited ARIA capture that contains none of the detail's quotes is from
    // another moment than the one described. Not every quote must match:
    // details also quote what was absent ("검수 필요" rather than "실패").
    const citedAria = [...cited].filter(file => ARIA_EXTENSIONS.test(file));
    const quotes = quotesIn(check?.detail).filter(isLongEnough);
    if (citedAria.length && quotes.length) {
      const text = citedAria.map(file => readAria(file, { ariaCache, readText, fileExists }) ?? "").join("\n");
      if (!quotes.some(quote => quotePattern(quote).test(text))) return [];
    }
    return [...cited];
  }

  const quotes = quotesIn(check?.detail);
  if (!quotes.length || !quotes.every(isLongEnough)) return [];
  for (const file of Array.isArray(runnerEvidence?.ariaSnapshots) ? runnerEvidence.ariaSnapshots : []) {
    if (!artifacts.includes(file)) continue;
    const snapshot = readAria(file, { ariaCache, readText, fileExists });
    if (snapshot !== null && quotes.every(quote => quotePattern(quote).test(snapshot))) return [file];
  }
  return [];
}

/** An ARIA snapshot without link addresses. A link to another plan says nothing about this one. */
function withoutAddresses(aria) {
  return aria.replace(/^\s*- \/url:.*$/gm, "");
}

/** What a user reads in an ARIA snapshot: without the roles and states it names things by. */
function screenText(aria) {
  return withoutAddresses(aria)
    .replace(/^(\s*- ['"]?)[a-z]+(?=[ :'"]|$)/gm, "$1")
    .replace(/(?: \[[a-z]+(?:=[^\]\s]*)?\])+(?=['"]?(?::|$))/gm, "");
}

/** A named thing in the snapshot's own notation, such as `switch "Auto-renew" [checked]`. Its state is on the screen too. */
function isSnapshotNode(quote) {
  return /^[a-z]+ "[^"]+"/.test(quote);
}

/**
 * The captures behind a claim that quotes the screen, or none unless every quote
 * is on one of them. The quotes of one claim may come from different pages, and a
 * short one is on several: "Basic" is a plan for sale on one page and the account's
 * plan on the next. Code cannot tell which is meant, so it names them all.
 *
 * @param {string[]} quotes
 * @param {string[]} files the runner's captures; only the text ones can show a quote
 * @param {{ fileExists: (path: string) => boolean, readText: (path: string) => string }} io
 * @returns {string[]}
 */
export function findCapturesOf(quotes, files, { fileExists, readText }) {
  const texts = files.filter(file => ARIA_EXTENSIONS.test(file));
  const reading = simplify => ({ ariaCache: new Map(), fileExists, readText: file => simplify(readText(file)) });
  const [screen, nodes] = [reading(screenText), reading(withoutAddresses)];
  const captures = quotes.map(quote => {
    if (!isLongEnough(quote)) return [];
    const pattern = quotePattern(quote);
    return texts.filter(file => pattern.test(readAria(file, isSnapshotNode(quote) ? nodes : screen) ?? ""));
  });
  return captures.every(shown => shown.length > 0) ? [...new Set(captures.flat())] : [];
}

/** Where a capture shows each of the quotes first. One that it does not show has no place. */
export function findPlacesOf(quotes, text) {
  return quotes.filter(isLongEnough).map(quote => text.search(quotePattern(quote))).filter(place => place >= 0);
}

const ARIA_EXTENSIONS = /\.(ya?ml|txt)$/i;

/** One character is on every screen. */
function isLongEnough(quote) {
  return quote.replace(/\s/g, "").length >= 2;
}

/** What a text quotes from the screen. */
export function quotesIn(detail) {
  return [...String(detail ?? "").matchAll(/"([^"\n]*)"|'([^'\n]*)'|“([^”\n]*)”/g)]
    .map(match => (match[1] ?? match[2] ?? match[3]).replace(/\s+/g, " ").trim());
}

/** A text as the source of a pattern that matches this text and nothing else. */
export const literally = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const NOT_INSIDE_A_WORD = "(?!(?<=[\\p{L}\\p{N}_])[\\p{L}\\p{N}_])";
const NOT_INSIDE_A_NUMBER = "(?!(?<=\\p{N})[.,]\\p{N}|(?<=\\p{N}[.,])\\p{N})";

/**
 * Whole words and numbers only, so that `Pro` is not found in `Product`, and `500` not
 * in `1,500`. One word may be cut: an agent that leaves a name out, as it is told to,
 * quotes "minsu님은 Heron 요금제를 쓰고 있어요" from the Korean honorific on, which is
 * written as part of the name.
 *
 * Spaces count only between digits. Two parts of a page have one between them in one
 * reading of it and none in another, but "1 10" is never "110".
 */
function quotePattern(quote) {
  const startsBehindName = /^님\S* \S/.test(quote);
  const pieces = quote.match(/\p{N}+(?:\s+\p{N}+)*|[^\p{N}\s]/gu) ?? [];
  const text = pieces.map(piece => literally(piece).replace(/\s+/g, "\\s+")).join("\\s*");
  const border = NOT_INSIDE_A_WORD + NOT_INSIDE_A_NUMBER;
  return new RegExp(`${startsBehindName ? "" : border}${text}${border}`, "u");
}

function readAria(file, { ariaCache, readText, fileExists }) {
  if (!ariaCache.has(file)) {
    ariaCache.set(file, null);
    try {
      if (fileExists(file)) ariaCache.set(file, readText(file).replace(/\s+/g, " "));
    } catch {
      // Cache unavailable evidence too, but never across normalization calls.
    }
  }
  return ariaCache.get(file);
}

export function hasConcreteEvidence(check, runnerEvidence = null, options = {}) {
  return resolveEvidenceRefs(check, runnerEvidence, options).length > 0;
}

/**
 * Real agents paraphrase a title even when told not to — dropping a project's
 * `"to be: "` prefix, or re-adding the scenario name. Exact-only matching read
 * that as "nothing was checked" and floored a complete run to manual_review, so
 * the ladder falls back to containment. The shorter side must still be
 * substantial and the match unambiguous, and each reported check can satisfy
 * only one planned item, so a single vague line cannot cover a whole plan.
 */
const MIN_FUZZY_MATCH_LENGTH = 8;

function containsEitherWay(a, b) {
  if (!a || !b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= MIN_FUZZY_MATCH_LENGTH && long.includes(short);
}

/**
 * Pair each planned check with at most one reported check, and report what was
 * left over on both sides. Coverage and the evidence manifest must agree on
 * this: when they used different rungs, a paraphrased title counted as covered
 * in one and as never-reported in the other.
 *
 * @returns {{ pairs: Map<number, object>, missing: string[], unplanned: object[] }}
 */
export function pairPlannedChecks(plannedChecks = [], checks = []) {
  const reported = checks.map(check => ({
    check,
    raw: String(check?.item ?? ""),
    norm: normalizeItem(check?.item),
    used: false,
  }));
  const byId = new Map();
  for (const entry of reported) {
    const id = entry.check?.checkId;
    if (typeof id === "string" && id) byId.set(id, byId.has(id) ? null : entry);
  }
  const planCounts = new Map();
  for (const planned of plannedChecks) {
    if (typeof planned?.checkId === "string" && planned.checkId) {
      planCounts.set(planned.checkId, (planCounts.get(planned.checkId) ?? 0) + 1);
    }
  }
  const pairs = new Map();
  const missing = [];
  const missingCheckIds = [];
  plannedChecks.forEach((planned, index) => {
    const identified = typeof planned !== "string";
    const item = identified ? String(planned?.item ?? "") : planned;
    const id = identified ? planned?.checkId : null;
    let hit;
    if (identified) {
      if (typeof id === "string" && id && planCounts.get(id) === 1) hit = byId.get(id);
    } else {
      const norm = normalizeItem(item);
      hit = reported.find(entry => !entry.used && entry.raw === item)
        ?? reported.find(entry => !entry.used && entry.norm === norm);
      if (!hit) {
        hit = reported
          .filter(entry => !entry.used && containsEitherWay(entry.norm, norm))
          .sort((a, b) => Math.abs(a.norm.length - norm.length) - Math.abs(b.norm.length - norm.length))[0];
      }
    }
    if (hit && !hit.used) {
      hit.used = true;
      pairs.set(index, hit.check);
    } else {
      missing.push(item);
      if (identified) missingCheckIds.push(typeof id === "string" ? id : null);
    }
  });
  return {
    pairs,
    missing,
    missingCheckIds,
    unplanned: reported.filter(entry => !entry.used).map(entry => entry.check),
  };
}

/** @returns {{ planned: number, addressed: number, missing: string[] }} */
export function buildCoverage(plannedChecks = [], checks = []) {
  const { missing, missingCheckIds, unplanned } = pairPlannedChecks(plannedChecks, checks);
  return {
    planned: plannedChecks.length,
    addressed: plannedChecks.length - missing.length,
    missing,
    ...(plannedChecks.some(check => typeof check !== "string") ? {
      missingCheckIds,
      unplannedCheckIds: unplanned.map(check => check.checkId ?? null),
    } : {}),
  };
}

export function isReadOnlyPlan(checklist = []) {
  return !checklist.some(test => MUTATING_POLICIES.has(test?.liveRunPolicy));
}

export function dedupeViolations(violations = []) {
  const seen = new Set();
  const unique = [];
  for (const violation of violations) {
    if (!violation?.kind) continue;
    const key = `${violation.kind}|${violation.detail ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ kind: violation.kind, detail: String(violation.detail ?? "") });
  }
  return unique;
}

/**
 * An address that may go into a report. A login redirect carries its one-time
 * code or token in the query or fragment, and a violation ends up in Slack and
 * GitHub issues.
 *
 * @param {string} address
 */
export function reportableUrl(address) {
  const url = new URL(address);
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href;
}

/**
 * Post-run HAR inspection — the only guard available with a blocking adapter,
 * whose spawnSync freezes the event loop so no live `context.route` handler can
 * run. `allowedOrigins` is the staging origin set; with none configured there is
 * nothing to compare a request against, so mutation analysis is skipped rather
 * than guessed at.
 */
export function analyzeHarViolations(
  har,
  { allowedOrigins = [], readOnly = true } = {}
) {
  const entries = har?.log?.entries ?? [];
  const allowed = new Set(
    allowedOrigins.map(origin => {
      try {
        return new URL(origin).origin;
      } catch {
        return String(origin);
      }
    })
  );
  const violations = [];

  for (const entry of entries) {
    const url = entry?.request?.url;
    if (!url) continue;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const method = String(entry?.request?.method ?? "GET").toUpperCase();
    const isDocument = entry?._resourceType === "document";

    if (allowed.size > 0 && isDocument && !allowed.has(parsed.origin)) {
      violations.push({ kind: "off-origin-navigation", detail: reportableUrl(url) });
      continue;
    }
    if (
      readOnly &&
      allowed.has(parsed.origin) &&
      method !== "GET" &&
      method !== "HEAD"
    ) {
      violations.push({
        kind: "unexpected-mutation",
        detail: `${method} ${parsed.pathname}`,
      });
    }
  }

  return dedupeViolations(violations);
}

/**
 * One rule per violation kind, applied as a floor:
 * - off-origin-navigation: the run left the site under test, so nothing it
 *   reports about the target can be trusted -> `fail`, cause HARNESS_DEFECT.
 * - unexpected-mutation / blocked-mutation: a write landed on a read-only plan,
 *   so staging state may have changed -> `manual_review` for a human.
 * Any other kind (capture-failed, blocked-off-site-mutation) is recorded but does
 * not move the verdict: neither a missing screenshot nor stopped statistics are a
 * product signal.
 */
export function violationFloor(kind) {
  if (kind === "off-origin-navigation") return "fail";
  if (
    kind === "unexpected-mutation" ||
    kind === "blocked-mutation" ||
    // The page was in a different account state than the project configured, so
    // the checks that ran are not the ones anyone planned.
    kind === "account-state-mismatch"
  ) {
    return "manual_review";
  }
  return "pass";
}

function deriveCause({ status, declared, checks, violations }) {
  if (status === "pass") return "NONE";
  if (violations.some(violation => violation.kind === "off-origin-navigation")) {
    return "HARNESS_DEFECT";
  }
  if (violations.some(violation => violation.kind === "account-state-mismatch")) {
    return "ENVIRONMENT_DEFECT";
  }
  const raw = typeof declared === "string" ? declared.trim().toUpperCase() : "";
  if (CAUSES.includes(raw) && raw !== "NONE") return raw;
  return worstCause(checks);
}

/** The cause that matters most among the checks. A run nobody can explain is the harness's own fault. */
export function worstCause(checks) {
  return CAUSE_PRIORITY.find(cause => checks.some(check => check.cause === cause)) ?? "HARNESS_DEFECT";
}

/**
 * @typedef {object} BrowseDecision
 * @property {Status} status
 * @property {string} cause
 * @property {string} summary
 * @property {Array<Record<string, any>>} checks
 * @property {{ planned: number, addressed: number, missing: string[] }} coverage
 * @property {string[]} evidence
 * @property {string} recommendedAction
 * @property {string} source
 * @property {Array<{ kind: string, detail: string }>} violations
 * @property {object} [agentMeta]
 */

/**
 * @typedef {string | { checkId?: string, item: string, [key: string]: unknown }} PlannedCheck
 */

/**
 * The decision of a run with one AI session. File access arrives in `options`:
 * the shell passes `evidenceIo` from node-io.mjs.
 *
 * @param {JsonValue} [raw] agent JSON, untrusted output of a user-selectable adapter
 * @param {{ plannedChecks?: PlannedCheck[],
 *           runnerEvidence?: object | null,
 *           violations?: Array<{ kind: string, detail?: string }>,
 *           fileExists: (path: string) => boolean,
 *           readText: (path: string) => string }} options
 * @returns {BrowseDecision}
 */
export function normalizeBrowseDecision(raw = {}, options) {
  const { plannedChecks = [], runnerEvidence = null, ...rest } = options;
  return decideSessions([{ raw, plannedChecks, runnerEvidence }], { ...rest, planRequired: false });
}

/** What the agent wrote, or "" when it gave no text. */
function textOf(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * One session's reported checks, each held against the evidence of that session
 * only: text another session saw proves nothing about this check.
 */
function normalizeSessionChecks({ raw, plannedChecks = [], runnerEvidence = null }, evidenceOptions, floorNotes) {
  const plannedById = new Map(plannedChecks.filter(check => check?.checkId).map(check => [check.checkId, check]));
  const plannedByItem = new Map();
  for (const planned of plannedChecks) {
    if (typeof planned?.item === "string" && planned.item && planned.checkId) {
      plannedByItem.set(planned.item, plannedByItem.has(planned.item) ? null : planned);
    }
  }

  return (Array.isArray(raw.checks) ? raw.checks : []).map(check => {
    const checkId = check?.checkId == null
      ? plannedByItem.get(check?.item)?.checkId ?? ""
      : typeof check.checkId === "string" ? check.checkId.trim() : "";
    const item = String(plannedById.get(checkId)?.item ?? check?.item ?? "Untitled check");
    const detail = String(check?.detail ?? "");
    const plannedCheck = plannedById.get(checkId);
    const requiredUploads = Object.values(plannedCheck?.requiredUploadFixtures ?? plannedCheck?.uploadFixtures ?? {});
    const uploadRefs = (Array.isArray(runnerEvidence?.uploads) ? runnerEvidence.uploads : [])
      .filter(receipt => requiredUploads.includes(receipt.path) && receipt.sha256 &&
        receipt.checkId === checkId)
      .map(receipt => receipt.receiptId);
    const evidenceRefs = resolveEvidenceRefs({ ...check, checkId }, runnerEvidence, evidenceOptions);
    // Attach owned captures for review; only the verified refs above can support a pass.
    const checkpointRefs = plannedCheck && !evidenceRefs.length
      ? resolveEvidenceRefs({
        checkId,
        evidenceRefs: (runnerEvidence?.checkpoints ?? [])
          .filter(checkpoint => checkpoint.checkId === checkId)
          .flatMap(checkpoint => checkpoint.evidenceRefs ?? []),
      }, runnerEvidence, evidenceOptions)
      : [];
    // A missing `confidence` is not a claim of low confidence — the evidence
    // predicate below already gates the pass. Only an explicit `low` demotes.
    const confidence = CONFIDENCES.has(check?.confidence)
      ? check.confidence
      : "medium";

    let result = CHECK_RESULTS.has(check?.result) ? check.result : "manual_review";
    if (!CHECK_RESULTS.has(check?.result)) {
      floorNotes.push(`"${item}" reported an unrecognised result`);
    }
    let demotedFrom = null;
    if (plannedCheck?.unwritten && result !== "fail") {
      // There was no question to answer, so no answer but a failure counts.
      if (result === "pass") demotedFrom = "pass";
      result = "manual_review";
      floorNotes.push(`"${item}" has no sentences in the spec documents to judge it by`);
    } else if (result === "pass") {
      if (confidence === "low") {
        result = "manual_review";
        demotedFrom = "pass";
        floorNotes.push(`"${item}" passed with low confidence`);
      } else if (requiredUploads.some(path => !(runnerEvidence?.uploads ?? []).some(receipt => receipt.path === path && uploadRefs.includes(receipt.receiptId)))) {
        result = "manual_review";
        demotedFrom = "pass";
        floorNotes.push(`"${item}" passed without a runner upload receipt`);
      } else if (evidenceRefs.length === 0) {
        result = "manual_review";
        demotedFrom = "pass";
        floorNotes.push(checkpointRefs.length
          ? `"${item}" has runner checkpoints but no verified observation`
          : `"${item}" passed without citing concrete evidence`);
      }
    }

    // "Not applicable" takes a test out of the verdict, so it has to be shown on
    // the page like a pass. Without that it is a skip nobody explained.
    let skipReason = result === "skip" && SKIP_REASONS.has(check?.skipReason) ? check.skipReason : null;
    if (skipReason === "not-applicable" && evidenceRefs.length === 0) {
      skipReason = null;
      floorNotes.push(`"${item}" was called not applicable without citing concrete evidence`);
    }

    const promise = textOf(check?.promise);
    const note = textOf(check?.note);
    return {
      ...(checkId ? { checkId } : {}),
      item,
      ...(promise ? { promise } : {}),
      detail,
      result,
      ...(note ? { note } : {}),
      confidence,
      cause: normalizeCause(check?.cause, { result }),
      evidenceRefs: evidenceRefs.length ? evidenceRefs : checkpointRefs,
      ...(requiredUploads.length ? { uploadRefs } : {}),
      ...(demotedFrom ? { demotedFrom } : {}),
      ...(skipReason ? { skipReason } : {}),
    };
  });
}

/**
 * A session whose only finding is that its test does not apply to this account
 * says nothing about the page, unless it calls the page a failure or blames a
 * defect all the same. Any other skip means the session could not do its work,
 * so it still counts. A status nobody defined may mean anything, a failure too.
 */
function isNotApplicable({ raw, checks }) {
  const reported = Array.isArray(raw.checks) ? raw.checks : [];
  const blamesDefect = [raw, ...reported].some(claim => DEFECTS.has(normalizeCause(claim?.cause, { result: "skip" })));
  return STATUSES.has(raw.status) && raw.status !== "fail" && !blamesDefect
    && checks.length > 0 && checks.every(check => check.skipReason === "not-applicable");
}

/**
 * The verdict of a run from all of its AI sessions. It is the worst of what the
 * sessions claim and what their checks show; no session can raise it. A run
 * whose tests are all for other accounts had none, and is never a pass.
 *
 * @param {Array<{ raw?: any, plannedChecks?: PlannedCheck[], runnerEvidence?: any }>} sessions
 * @param {{ violations?: Array<{ kind: string, detail?: string }>,
 *           fileExists: (path: string) => boolean,
 *           readText: (path: string) => string,
 *           planRequired?: boolean }} options `planRequired: false` reads an answer that has no plan to compare with
 * @returns {BrowseDecision}
 */
export function decideSessions(sessions, { violations = [], fileExists, readText, planRequired = true }) {
  const evidenceOptions = { fileExists, readText, ariaCache: new Map() };
  const floorNotes = [];
  const reports = sessions.map(session => ({
    raw: session.raw ?? {},
    plannedChecks: session.plannedChecks ?? [],
    checks: normalizeSessionChecks({ ...session, raw: session.raw ?? {} }, evidenceOptions, floorNotes),
  }));
  const applicable = reports.filter(report => !isNotApplicable(report));
  const counted = applicable.length ? applicable : reports;

  const plannedChecks = reports.flatMap(report => report.plannedChecks);
  const ownIds = report => report.plannedChecks.map(planned => planned?.checkId);
  // A session answers for its own checks. One that reports another session's
  // check loses the id, so the report counts as unplanned instead of covering a
  // check nobody ran.
  const checks = reports.flatMap(report =>
    report.checks.map(({ checkId, ...check }) =>
      checkId && (ownIds(report).includes(checkId) || !plannedChecks.some(planned => planned?.checkId === checkId))
        ? { checkId, ...check }
        : check
    )
  );
  const coverage = buildCoverage(plannedChecks, checks);
  const uniqueViolations = dedupeViolations(violations);

  // A session where nothing was actually executed (all skip, e.g. login failure)
  // must never report green — same principle as pytest exit code 5 / Playwright
  // "no tests found".
  const idle = counted.filter(report => report.checks.every(check => check.result === "skip"));
  if (idle.length && idle.length === counted.length) floorNotes.push("no check was executed");
  else if (idle.length) floorNotes.push(`not executed: ${idle.map(plannedNames).join(", ")}`);
  let derived = checks.some(check => check.result === "fail")
    ? "fail"
    : checks.some(check => check.result === "manual_review") || idle.length
      ? "manual_review"
      : "pass";

  if (planRequired && plannedChecks.length === 0) {
    derived = worst(derived, "manual_review");
    floorNotes.push("the plan has no test, so nothing shows that the page works");
  }
  if (coverage.missing.length > 0) {
    derived = worst(derived, "manual_review");
    floorNotes.push(
      `${coverage.missing.length} planned check(s) unaddressed: ${coverage.missing.join(", ")}`
    );
  }
  if (coverage.unplannedCheckIds?.length) {
    derived = worst(derived, "manual_review");
    floorNotes.push("Unplanned, missing, or duplicate check IDs were reported");
  }

  for (const violation of uniqueViolations) {
    const floor = violationFloor(violation.kind);
    if (floor !== "pass") {
      derived = worst(derived, floor);
      floorNotes.push(`${violation.kind}: ${violation.detail}`);
    }
  }

  // Normalization may only downgrade the agent's own verdict, never upgrade
  // it: if the agent said manual_review/fail, checks cannot turn that into pass.
  // A top-level skip, a missing status or any other string is not a verdict the
  // agent gave: it claims manual_review, so it can never end as a pass.
  const claimOf = ({ raw }) => (STATUSES.has(raw.status) ? raw.status : "manual_review");
  const claim = sessions.length ? counted.map(claimOf).reduce(worst) : "manual_review";
  for (const { raw } of counted) {
    if (STATUSES.has(raw.status)) continue;
    floorNotes.push(
      raw.status === undefined
        ? "the agent reported no status"
        : `the agent status ${JSON.stringify(String(raw.status))} is not pass, fail or manual_review`
    );
  }
  const status = worst(claim, derived);
  if (status !== claim && floorNotes.length === 0) {
    floorNotes.push(`the checks derive ${status} where the agent claimed ${claim}`);
  }

  // The sessions that gave the final status explain it; when the checks alone
  // lowered the run, any counted session may. Without one test that applies, the
  // gap is in the documents: none of them describes this account.
  const deciding = counted.filter(report => claimOf(report) === status);
  const declared = applicable.length
    ? CAUSE_PRIORITY.find(cause =>
        (deciding.length ? deciding : counted).some(({ raw }) => normalizeCause(raw.cause, { result: "skip" }) === cause)
      )
    : "SPEC_GAP";
  const summary = sessions.length
    ? joinSessionTexts(reports, raw => raw.summary ?? "Hermes QA judgment completed.")
    : "No test was judged.";
  const agentMetas = reports.map(report => report.raw.agentMeta).filter(Boolean);
  return {
    status,
    cause: deriveCause({
      status,
      declared,
      checks: counted.flatMap(report => report.checks),
      violations: uniqueViolations,
    }),
    summary: floorNotes.length
      ? `${summary}\n\nVerdict floor applied — ${floorNotes.join("; ")}.`
      : summary,
    checks,
    coverage,
    evidence: reports.flatMap(({ raw }) => (Array.isArray(raw.evidence) ? raw.evidence.map(String) : [])),
    recommendedAction: joinSessionTexts(reports, raw => raw.recommendedAction ?? ""),
    source: reports[0]?.raw.source ?? "hermes-agent",
    violations: uniqueViolations,
    ...(agentMetas.length ? { agentMeta: mergeAgentMeta(agentMetas) } : {}),
  };
}

function plannedNames({ plannedChecks }) {
  return plannedChecks.map(planned => (typeof planned === "string" ? planned : planned.item)).join(", ");
}

/** One session keeps its own words; several are told apart by their check. */
function joinSessionTexts(reports, read) {
  if (reports.length === 1) return String(read(reports[0].raw));
  return reports
    .map(report => ({ name: plannedNames(report), text: String(read(report.raw)).trim() }))
    .filter(({ text }) => text)
    .map(({ name, text }) => `${name}: ${text}`)
    .join("\n");
}

/** The sessions ran one after another, so the run took their sum. */
function mergeAgentMeta(metas) {
  if (metas.length === 1) return metas[0];
  return {
    ...metas[0],
    durationMs: metas.reduce((total, meta) => total + (Number(meta.durationMs) || 0), 0),
    sessions: metas.length,
  };
}

/**
 * Planned check -> verdict + evidence, plus an explicit marker for every planned
 * check the agent never mentioned. Checks the agent invented (not in the plan)
 * are listed too, with `planned: false`.
 */
export function buildEvidenceManifest({
  runId = null,
  plannedChecks = [],
  checks = [],
  runnerEvidence = null,
} = {}) {
  const { pairs, unplanned } = pairPlannedChecks(plannedChecks, checks);

  const items = plannedChecks.map((planned, index) => {
    const item = typeof planned === "string" ? planned : String(planned?.item ?? "");
    const identity = typeof planned?.checkId === "string" ? { checkId: planned.checkId } : {};
    const check = pairs.get(index);
    if (!check) {
      return {
        ...identity,
        item,
        planned: true,
        addressed: false,
        result: "unaddressed",
        cause: "HARNESS_DEFECT",
        detail: "The agent never reported this planned check.",
        evidenceRefs: [],
      };
    }
    return {
      ...identity,
      item,
      planned: true,
      addressed: true,
      result: check.result,
      cause: check.cause,
      detail: check.detail,
      evidenceRefs: check.evidenceRefs,
    };
  });

  for (const check of unplanned) {
    items.push({
      ...(check.checkId ? { checkId: check.checkId } : {}),
      item: check.item,
      planned: false,
      addressed: true,
      result: check.result,
      cause: check.cause,
      detail: check.detail,
      evidenceRefs: check.evidenceRefs,
    });
  }

  return { ...(runId ? { runId } : {}), items, runnerEvidence: runnerEvidence ?? null };
}

/**
 * Turn budget scaled to the plan: a 3-test page never needed 150 turns, and a
 * 30-test page should not be cut off at a flat one. The override (the shell
 * passes QA_JUDGE_MAX_TURNS) wins.
 *
 * @param {number} executableTests
 * @param {string | number | undefined} override
 */
export function resolveJudgeTurnBudget(executableTests, override) {
  const parsed = Number(override);
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  const scaled = 12 + 8 * Math.max(0, Number(executableTests) || 0);
  return Math.min(JUDGE_TURNS_MAX, Math.max(JUDGE_TURNS_MIN, scaled));
}
