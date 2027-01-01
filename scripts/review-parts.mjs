/**
 * How a review is divided when its captures do not fit into one prompt, and how
 * its parts become one review again — Core.
 *
 * The captures that one answer rests on go in whole when a prompt holds them. Cut
 * off, they can lack the very line that proves the answer wrong. A page too long
 * for that is shown around what the answer quotes, and the review says so: an
 * answer nobody looked at again would keep its page unsettled every night.
 */
import { findPlacesOf, quotesIn } from "./judge-verdict.mjs";

/** About as much screen text as a model reads with care next to the plan and the judgment. */
export const MAX_PART_CHARS = 100_000;
/** A capture that no answer rests on is background: its beginning has to do. */
export const MAX_UNCITED_CHARS = 12_000;
const MAX_UNCITED_FILES = 100;
/** The status of a capture that was cut although an answer rests on it. */
const CUT = "truncated to what surrounds the quotes";

/**
 * A file the runner captured, with its text, or with a `status` that says why
 * it has none. One that shows what another shows points to it with `sameAs`.
 * `cutFrom` is the whole text while `text` is only a passage of it.
 *
 * @typedef {{ path: string, status: string, text?: string, sameAs?: string }} Snapshot
 * @typedef {Snapshot & { cutFrom?: string }} Capture
 * @typedef {{ checks: any[], snapshots: Snapshot[], shown: Map<string, Snapshot>, size: number }} Part
 */

/** The snapshots the account was read from. No check cites them, yet they decided which tests were left out. */
export function listAccountCaptures(situation) {
  return [...new Set((situation?.facts ?? []).flatMap(({ captures }) => captures))];
}

/** @returns {Part} */
function openPart() {
  return { checks: [], snapshots: [], shown: new Map(), size: 0 };
}

/**
 * What a part knows a text by. Two captures that only read alike around a quote
 * are not the same, so a passage is known together with what it was cut from.
 */
function keyOf({ text, cutFrom }) {
  return cutFrom ? `${cutFrom}\0${text}` : text;
}

/** What the part grows by when it takes the captures in: each text once. */
function growthOf(part, captures, limit = Infinity) {
  const textAt = new Map(captures.filter(({ text }) => text).map(capture => [keyOf(capture), capture.text]));
  return [...textAt].reduce((size, [key, text]) => (part.shown.has(key) ? size : size + Math.min(text.length, limit)), 0);
}

function fits(part, captures, limit) {
  return part.size + growthOf(part, captures, limit) <= MAX_PART_CHARS;
}

/** @param {Capture} capture what it becomes in this part: itself, a pointer to the same text, its beginning, or a note that it is missing */
function shownAs(part, capture, limit) {
  const { path, status, text } = capture;
  if (!text) return { path, status };
  const same = part.shown.get(keyOf(capture));
  if (same) return { path, status: same.status, sameAs: same.path };
  if (!fits(part, [capture], limit)) return { path, status: "omitted: no room left in this prompt" };
  return text.length > limit ? { path, status: "truncated", text: text.slice(0, limit) } : { path, status, text };
}

/** The text around these places, with as much on both sides of each as the limit allows, or its beginning without a place. */
function passagesAround(places, text, limit) {
  const within = reach => {
    const passages = [];
    for (const place of places.length ? places.toSorted((a, b) => a - b) : [0]) {
      const [from, to] = [Math.max(0, place - reach), place + reach];
      const last = passages.at(-1);
      if (last && from <= last.to) last.to = to;
      else passages.push({ from, to });
    }
    return passages.map(({ from, to }) => text.slice(from, to)).join("\n[…]\n");
  };
  for (let reach = limit; reach > 0; reach = Math.floor(reach * 0.9)) {
    const passages = within(reach);
    if (passages.length <= limit) return passages;
  }
  return text.slice(0, limit);
}

/**
 * The captures of one claim, in a length that one prompt holds: as they are, or
 * the long ones cut to an equal share each.
 *
 * @param {Snapshot[]} captures
 * @param {string[]} quotes what the claim quotes from them
 * @returns {Capture[]}
 */
function cutToFit(captures, quotes) {
  if (fits(openPart(), captures)) return captures;
  const share = Math.floor(MAX_PART_CHARS / new Set(captures.flatMap(({ text }) => text || [])).size);
  return captures.map(({ path, status, text = "" }) =>
    text.length > share
      ? { path, status: CUT, text: passagesAround(findPlacesOf(quotes, text), text, share), cutFrom: text }
      : { path, status, text });
}

function take(part, captures, limit = Infinity) {
  for (const capture of captures) {
    // Two checks can quote different passages of one long capture.
    if (part.snapshots.some(({ path }) => path === capture.path) && (!capture.text || part.shown.has(keyOf(capture)))) continue;
    const snapshot = shownAs(part, capture, limit);
    part.snapshots.push(snapshot);
    if (!snapshot.text) continue;
    part.size += snapshot.text.length;
    part.shown.set(keyOf(capture), snapshot);
  }
}

/** What the review has to say about the captures it got only in part. */
function listCuts({ snapshots }) {
  const cut = new Set(snapshots.filter(({ status }) => status === CUT).map(({ path }) => path));
  return cut.size ? [`Too long for one prompt, so the reviewer got only what surrounds the quotes: ${[...cut].join(", ")}`] : [];
}

/**
 * The prompts a review needs: each has some of the checks with every capture
 * they cite. The account belongs to the first. What nobody cites goes where room
 * is left, and never makes a prompt of its own.
 *
 * @param {any} judgment
 * @param {Snapshot[]} captures
 * @returns {Array<{ judgment: any, snapshots: Snapshot[], warnings: string[] }>} a run that fits into one prompt keeps its judgment as it is
 */
export function planReviewParts(judgment, captures) {
  const captureAt = new Map(captures.map(capture => [capture.path, capture]));
  const capturesAt = (paths, quotes) => cutToFit([...new Set(paths)].flatMap(path => captureAt.get(path) ?? []), quotes);

  const parts = [openPart()];
  take(parts[0], capturesAt(listAccountCaptures(judgment.situation), (judgment.situation?.facts ?? []).flatMap(({ quotes }) => quotes)));
  for (const check of judgment.checks ?? []) {
    const cited = capturesAt(check.evidenceRefs ?? [], quotesIn(check.detail));
    let part = parts.find(candidate => fits(candidate, cited)) ?? parts.find(({ snapshots }) => snapshots.length === 0);
    if (!part) parts.push(part = openPart());
    part.checks.push(check);
    take(part, cited);
  }

  const isTaken = new Set(parts.flatMap(({ snapshots }) => snapshots.map(({ path }) => path)));
  const uncited = captures.filter(({ path }) => !isTaken.has(path));
  for (const capture of uncited.slice(0, MAX_UNCITED_FILES)) {
    take(parts.find(part => fits(part, [capture], MAX_UNCITED_CHARS)) ?? parts[0], [capture], MAX_UNCITED_CHARS);
  }
  if (uncited.length > MAX_UNCITED_FILES) {
    parts[0].snapshots.push({ path: "(additional captures)", status: `omitted: ${uncited.length - MAX_UNCITED_FILES} more that no check cites` });
  }

  const { situation: _readInTheFirst, ...others } = judgment;
  return parts.map((part, index) => ({
    judgment: parts.length === 1 ? judgment : { ...(index === 0 ? judgment : others), checks: part.checks },
    snapshots: part.snapshots,
    warnings: listCuts(part),
  }));
}

const SEVERITY = ["pass", "concern", "fail"];

/** The worst score of any part, with what was said for it. */
function joinCriterion(scores) {
  const worst = Math.max(...scores.map(({ verdict }) => SEVERITY.indexOf(verdict)));
  const decisive = scores.filter(({ verdict }) => SEVERITY.indexOf(verdict) === worst);
  const all = key => [...new Set(decisive.flatMap(score => score[key]))];
  return {
    ...decisive[0],
    detail: [...new Set(decisive.map(({ detail }) => detail))].join(" "),
    affectedChecks: all("affectedChecks"),
    runWide: decisive.some(({ runWide }) => runWide),
    citations: all("citations"),
    unstable: scores.some(({ unstable }) => unstable),
  };
}

/**
 * One review from the reviews of its parts. Whatever one of them found stands.
 *
 * @template {Record<string, any>} R
 * @param {R[]} reviews
 * @param {any} judgment the whole judgment, of which each part had some checks
 * @returns {R}
 */
export function joinReviewParts(reviews, judgment) {
  if (reviews.length === 1) return reviews[0];
  const all = key => reviews.flatMap(review => review[key]);
  return {
    ...reviews[0],
    overallReview: reviews.some(({ overallReview }) => overallReview === "flagged") ? "flagged" : "approved",
    summary: reviews.map(({ summary }, index) => `Part ${index + 1}: ${summary}`).join("\n"),
    doubts: all("doubts"),
    outvoted: all("outvoted"),
    unchecked: all("unchecked"),
    criteria: reviews[0].criteria.map((_criterion, index) => joinCriterion(reviews.map(({ criteria }) => criteria[index]))),
    recommendations: all("recommendations"),
    warnings: [...new Set(all("warnings"))],
    unstable: reviews.some(({ unstable }) => unstable),
    parts: reviews.length,
    reviewedJudgment: { ...reviews[0].reviewedJudgment, checks: judgment.checks },
  };
}
