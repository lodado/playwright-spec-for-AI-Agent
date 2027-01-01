/**
 * The rules a live page is judged by — Core. The judge, the reviewer that
 * doubts it and the benchmark that measures it are all given these sentences,
 * so none of them works by a rule the others do not know.
 *
 * CI compares a value with the one the test expects, in a situation it made up.
 * On the live page the value is whatever this account has today, so the question
 * is another one: does a user get what the test's title promises?
 */

/** Why the page is looked at again after CI ran the same test. */
export const LIVE_QUESTION =
  "CI already compared exact values with mocked data. You check what CI cannot: whether the promise of the test's title holds on the live page, for this account, with the data it has today.";

/** The promise comes first: whoever has written it down judges that, and not the wording. */
export const JUDGING_STEPS = [
  "1. `promise`: what the title promises a user, in one sentence and without concrete values.",
  "2. `detail`: what the page shows about it. Quote the page.",
  "3. `result`: decide.",
];

/** The plan's sentences say which content is meant. A form they mention in passing is no promise. */
export const PLAN_READING =
  "In the plan, `Given` is what must already be true and `When` is what to do. `Then` and `Never` explain the title, and a person approved them: where the title leaves open what a user gets, they say which content that is. Take their meaning, not their wording. A position, an order or a layout that only they mention is not part of the promise.";

/** The screens that show nothing of the product. A 404 is none of them: a page that is gone is a defect. */
export const NEVER_REACHED = "A login form, access denied, a network or server error, or loading that does not end.";

export const RESULT_RULES = [
  "- `pass`: a user gets what the title promises. Other wording, numbers, dates, names, order or layout do not matter, unless the title is about them, as in \"newest first\". A title that quotes a label, or says \"table\" or \"dialog\", only names the thing. Write a difference in wording into `note`. Under the `liveRunPolicy` `judgment-interaction-no-confirm` nobody takes the step that confirms: a `pass` then says that a user gets as far as that step, and the report marks it as not confirmed.",
  "- `fail`: a user does not get it. The information or control is missing, is broken (NaN, undefined, empty, an error in its place), or contradicts what the page shows elsewhere. A 404 is a `fail` too, and so is an error that the test's own step leads to.",
  `- \`skip\` with \`"skipReason": "blocked"\`: the content was never reached. ${NEVER_REACHED} Never \`pass\` on such a screen, unless the title is about that very screen.`,
  "- `skip` with `\"skipReason\": \"not-applicable\"`: the Given does not hold for this account or its data. What the titles around the test (`context`) say about the account or its data belongs to the Given. Quote the place on the page that shows this; without captured evidence the skip goes to a person. That the thing the test is about is missing, or that a default stands in its place, shows nothing about the Given: a defect looks the same. A control that is missing although the Given holds is a `fail`, never a reason to leave the test out.",
  "- `manual_review`: two readings of the title lead to different results, or the promise is not kept and nothing on the page shows whether the Given holds. Name both readings, or what would settle it.",
];
