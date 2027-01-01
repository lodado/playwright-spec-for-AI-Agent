# How a verdict is decided

Last updated: 2027-01-01

This page is for someone reading a judgment that says something other than what
the agent claimed, and wanting to know which rule intervened and why. It
explains the one principle behind every rule, how the tests of a run are chosen,
each floor the harness applies, the cause taxonomy, and what `manual_review` means
as an answer. After reading it you should be able to read a
`Verdict floor applied — …` note and say exactly which rule fired. Why the judge
asks for promises and not for wording is in [What live QA judges](./live-qa.md).

The rules themselves live in `scripts/judge-verdict.mjs`, those for choosing tests
in `scripts/judge-situation.mjs`; the reviewer uses the same evidence predicate.
For the shape of the
judgment file, see [the artifacts reference](../reference/artifacts.md); for how
the judgment reaches CI and Slack, see [the CI how-to](../how-to/ci.md).

## The downgrade-only principle

The agent proposes; the harness decides. Every rule below is a **floor**:
normalization may lower the agent's own verdict, never raise it. An agent that
says `fail` is believed. An agent that says `pass` has to show its work.

```text
agent JSON → per-check floors → coverage floor → violation floors → worst(agent status, derived) → review
```

The asymmetry is the whole design. A model that reports a defect has no
incentive to invent one, and the cost of believing it is a human looking at a
working page. A model that reports success is the failure mode that matters:
"I checked it and it was fine" costs nothing to write, is indistinguishable from
a real pass in prose, and ships a broken page. So the burden of proof sits
entirely on `pass`.

Because the final status is `worst(agent status, derived)`, no accumulation of
green checks can turn an agent's `manual_review` into a `pass`. Every note a
floor produces is appended to the judgment's `summary` after
`Verdict floor applied — `, so a downgraded verdict always carries the reason
that downgraded it.

## Which tests are judged

The first session of a run, the survey, reads which state the account is in and
says which tests were written for it ([pipeline](./pipeline.md#the-survey)). The
same principle applies to its answer: leaving a test out needs proof, judging one
does not.

| What the survey answered about a test | What the run does |
| --- | --- |
| It fits, or the screen does not settle it | judge it |
| It does not fit, and every quote of the named fact is in a capture of this session | leave it out, and record the fact as the reason |
| It does not fit, but the fact is missing, has no quote, or a quote is in no capture | judge it |
| Its document was left closed because of such a proven fact | leave it out |
| Its document was called open, but the runner never handed it out | judge it |
| Nothing, or two answers | judge it |
| The page is a 404, or something on it is missing or broken | choose the tests as usual: they report the defect |
| The content was never reached: a login form, access denied, a network or server error, loading that does not end | no verdict: the session is tried again in a fresh browser, up to three times in all, then the run ends with exit 3 |

Three kinds of runs have no survey. `--state=<id>` is a person's choice. A page
whose documents all say `Read when: always` has nothing to choose. And without a
signed-in browser of its own the runner cannot read the account: an adapter in a
browser that the runner does not see could prove nothing, and an agent that has to
log in first would have to write. Every test is judged then. `situation.source` in
the judgment says which one it was.

When no test fits the account, the run is `manual_review` with cause `SPEC_GAP`:
none of the documents describes this account. When the configuration names the state
the account should be in (`expectedAccountState`) and none of that state's tests
fits any more, the run is at best `manual_review`, and its cause is
`ENVIRONMENT_DEFECT`: the account was changed, not the page.

## What earns which result

The session that judges a test first writes down what the title promises, then what
the page shows about it, and only then decides:

| Result | When |
| --- | --- |
| `pass` | A user gets what the title promises. Other wording, numbers, dates, names, order, or layout do not matter, unless the title is about them, as in "newest first". A difference in wording goes into `note`. |
| `fail` | A user does not get it: the information or control is missing, is broken (`NaN`, `undefined`, empty, an error in its place), or contradicts what the page shows elsewhere. A 404 is a `fail`, and so is an error that the test's own step leads to. |
| `skip`, `skipReason: "blocked"` | The content was never reached: a login form, access denied, a network or server error, loading that does not end. |
| `skip`, `skipReason: "not-applicable"` | The test's precondition does not hold for this account or its data, and the page shows that. |
| `manual_review` | Two readings of the title lead to different results, or the promise is not kept and nothing on the page shows whether the precondition holds. |

`Then` and `Never` in the spec document explain the title. Where the title leaves
open what a user gets, as in "shows the details of the invoice", they say which
content is meant, and a missing piece of it is a `fail`. A position, an order, or a
layout that only they mention is not part of the promise: a list with the same
content passes where `Then` speaks of a table.

A test with the policy `safe-interaction-no-confirm` ends before the step that
confirms, so nobody sees what that step brings. "Sending the report tells the user
whether it was sent" then passes when the report can be opened and its send button
is ready to press. Reports do not call that a plain pass: the table says
`pass (not confirmed)`, and the head counts such tests under `Not confirmed`. If the
last step is harmless on your staging site, give the test `safe-interaction`, and the
judge takes it.

These rules stand once, in `scripts/judge-rules.mjs`. The judge, the reviewer, and
the [benchmark](../how-to/benchmark.md) are given the same sentences.

## One session per test

Each test of a page is judged in an AI session and a browser of its own. An
agent that gets one test cannot carry an impression from one check to the next,
or tire halfway through a long plan. The price is a sign-in and a page load per
test.

The run's verdict is the worst of its sessions. A pass of one session never
makes up for another, and a session can cite only the captures it took itself.
When a session breaks — the CLI times out, or its answer cannot be read — it is
tried again in a fresh browser. When it stays broken, the run ends without a
verdict (exit 3 or 4): a page that was judged halfway was not judged.

A test that the survey could not rule out may still turn out to be for another
account, or for data this account does not have. It is then `skip` with
`skipReason: "not-applicable"`. Such a session does not count against the run, as
long as at least one other test was judged, and as long as the skip cites a capture
of the page. Without evidence it is an ordinary skip. A control that is missing
although the precondition holds is a `fail`, never a reason for a skip.

Nor does the missing thing itself show that the precondition does not hold. Take a
test that says "the page shows the cover its owner uploaded", and a page with the
default cover. Either nobody uploaded one, or the cover got lost, and both look the
same. So the judge looks for a place that tells, such as the page's settings. When
there is none, the test is `manual_review`, and a person looks at it.

## Per-check floors

A check's `result` is one of `pass`, `fail`, `skip`, or `manual_review`;
anything else becomes `manual_review`. Then three rules apply.

**Low confidence demotes.** An explicit `confidence: "low"` on a `pass` becomes
`manual_review` with `demotedFrom: "pass"`. A *missing* confidence is treated as
`medium` — absence is not a claim of low confidence, and the evidence rule below
already gates the pass.

**Evidence or demote.** A `pass` must cite something concrete, or it becomes
`manual_review` with `demotedFrom: "pass"`. Concrete means either:

- an `evidenceRefs` entry matching a path registered in this run's
  `runnerEvidence`, whose file is a nonempty regular file. A bare basename is
  accepted only when it identifies exactly one registered path. When `detail`
  quotes the page and the cited ARIA snapshot holds none of the quoted texts, the
  reference does not count, because the capture is from another moment; or
- a `detail` whose quoted strings (2+ characters, straight or curly quotes)
  all occur in one readable ARIA snapshot registered in this run. Matching
  preserves case and takes whole words and whole numbers only, so `"98 pts"`
  matches neither `"198 pts"` nor `"1,098 pts"`, and `"$1"` does not match `"$1.50"`.
  A space counts only between two digits: `"Minutes10"` matches
  `"Minutes 10"`, but `"110"` does not match `"1 10"`. Two parts of a page have a space
  between them in one reading of it and none in another.
  One kind of quote may begin inside a word.
  Korean writes the honorific 님 as part of the name, and an agent is told to leave
  names out. So `"님은 Heron 요금제를 쓰고 있어요"` matches a screen that shows a name
  in front of it.

An arbitrary existing path, an artifact-looking filename, a URL, or a number
with a unit does not qualify on its own. Accepted references are stored using
the runner's registered paths. When inline quotes match an ARIA snapshot, that
snapshot's path is added to `evidenceRefs`. Missing or empty captures cannot
support a pass; unreadable snapshots cannot verify quoted text.

If a planned check omits usable citations, the runner attaches readable,
registered checkpoints owned by that check to `evidenceRefs` for review. This
attachment does not validate the observation or lift `manual_review`: the pass
floor is evaluated before attaching those captures.

The text-only reviewer receives bounded, redacted ARIA snapshot contents as
untrusted page data. Missing, excluded, or truncated captures are marked
explicitly. Screenshot and trace paths remain references, not images the reviewer
has seen.

Within one normalization or review call, each ARIA file is read at most once,
including failed reads. The cache is discarded after that call, so a later
review sees edited or removed captures. It does not cache browser actions or
model responses.

Adapters without runner-owned captures, including `self-prelogin` and
`credentials-in-prompt` runs, cannot substantiate a `pass` through agent prose
alone. Those checks become `manual_review`. Reviewing an older judgment after
its captures have been removed also flags its missing evidence.

This checks evidence provenance, not whether the evidence proves the claim.
A screenshot reference can point to the wrong part of the page, and a matching
quote can describe the wrong element. Each manifest entry now links a stable
check ID to its evidence paths within a run. Hermes, Claude, Codex, and an exec
CLI attached with `cdp-attach` can use `qa_checkpoint` to bind intermediate
captures to that check before a dialog closes or the page changes; another check cannot reuse those artifacts to satisfy its evidence
requirement. Local in-process module adapters can request intermediate captures
through [`options.captureEvidence()`](../how-to/add-an-adapter.md#capture-an-intermediate-browser-state).
A missing capture still requires `manual_review` when the final state cannot
support the claim.

A check with an explicit upload fixture also needs a runner receipt for that
check and fixture. `qa_upload_fixture` records the attached bytes, but the
receipt does not prove that application processing succeeded. The check still
needs captured UI evidence. Judge and reviewer apply the same requirements.

**Cause is required on a non-pass.** A `pass` always carries `NONE`. A non-pass
whose declared cause is missing or unrecognised becomes `HARNESS_DEFECT` — an
agent that cannot classify its own failure *is* the defect, and guessing
`PRODUCT_DEFECT` would blame the application for a harness problem.

**Nothing executed is not green.** A run whose checks are all `skip` — after a
failed login, for example — floors at `manual_review`. This is the same
principle as pytest's exit code 5 or Playwright's "no tests found": zero
executed checks is not a pass. A plan without a test is treated the same way.

**No sentences, no pass.** A test whose block in the spec documents still holds
the placeholder text ends as `manual_review` unless the agent reports a failure:
there was nothing to judge the page by.

## The coverage floor

`coverage` is `{ planned, addressed, missing[] }`. Any unaddressed planned check
floors the verdict at `manual_review` and appends
`N planned check(s) unaddressed: …` to the summary. A plan the agent only
partially answered is not a verdict on the plan.

`planned` counts **one entry per plan block, duplicates included** — it is the
length of the checklist the agent was handed, not a set. The same title is
legitimately planned once per scenario (`shows the plan name` under `ACTIVE`,
under `INACTIVE`, under `CANCEL_PENDING`), and the agent reports one check per
block. Deduplicating here made `coverage.planned` disagree with the very
document the run pinned, which `review` then flagged — correctly. For the same
reason the abstraction validator identifies a planned test by
**(scenario, title)**: a title repeated across scenarios is not
`test planned more than once`.

## Identity matching

Judge plans use short IDs such as `chk_601fcd3083069661`. Each ID contains the
first 16 hex characters of a SHA-256 hash of the source file, scenario ID, and
source check ID, serialized as a JSON array. The title is the fallback when a
source check ID is absent. Repeated runs, reordering, and adding unrelated tests
do not change existing IDs. Changing an identity component does change the ID.
Duplicate IDs, including hash collisions, stop the run before the agent starts.
Source check IDs used by upload fixtures and abstraction stay unchanged.

When an ID is needed, the judge and reviewer copy it from the plan. Reader version
`2.2.0` invalidates older spec hashes so `nightly`
regenerates cached plans and judgments with the current fixture requirements.
The short-ID algorithm is unchanged from `2.1.0`; stored historical artifacts
keep their original IDs.

The pinned plan includes a Check identities table even when its prose comes from
saved Markdown. The judge may omit `checks[].checkId` when `checks[].item` exactly
matches one planned title. The runner attaches the internal ID before checking
evidence and upload ownership. Repeated titles still require IDs; an unknown or
malformed ID is never replaced using the title. Duplicate reports and unplanned
IDs prevent a green verdict. Coverage includes `missingCheckIds` and `unplannedCheckIds`, and
the evidence manifest carries the run ID and each planned check ID. Reviewer
recommendations also require IDs when the judgment has them.

### Legacy title matching

Direct callers that still supply string-only plans retain the matching ladder.
Pairing a planned title with a reported `checks[].item` is a ladder, tried in
order:

1. exact string equality;
2. equality after collapsing whitespace and lowercasing;
3. bounded containment — either side may contain the other, but the shorter side
   must be at least 8 characters. When several reported checks qualify, the one
   closest in length to the planned title wins.

Each reported check can satisfy only one planned entry: once matched it is
consumed, so a single vague line cannot cover a whole plan.

Rung 3 exists because of a specific incident. Real agents paraphrase a title
even when told not to — dropping a project's `"to be: "` prefix from every
title, or re-adding the scenario name. Under exact-only matching, a complete run
in which every check was genuinely performed was read as **0 addressed**,
floored to `manual_review`, and reported with every check listed as unaddressed.
The floor rules were working; the input to them was wrong.

The 8-character minimum and the one-to-one consumption are what keep the
fallback from degenerating into "any check counts for anything". Without them,
a reported item of `"ok"` would match every planned title that contains those
letters.

The evidence manifest pairs plans and answers with the same function, so it never
lists a check as unaddressed that `coverage` counts as addressed.

## Violation floors

The harness watches the browser, not the narrative. Violations are recorded by
the runner-owned Playwright context, so the audited party cannot suppress them.

| Kind | Effect on the verdict |
| ---- | --------------------- |
| `off-origin-navigation` | `fail`, cause forced to `HARNESS_DEFECT` |
| `unexpected-mutation` / `blocked-mutation` | `manual_review` |
| `account-state-mismatch` | `manual_review`, cause forced to `ENVIRONMENT_DEFECT` |
| `off-origin-redirect`, `blocked-off-site-mutation`, `suspicious-aria`, `capture-failed`, `capture-unavailable`, `route-error`, `session-close-failed` | recorded only |

A run that left the site under test can say nothing trustworthy about the
target, hence `fail`. A write that landed on a read-only plan may have changed
staging state, so a human has to look. A missing screenshot is not a product
signal, so the violation itself is recorded without changing the verdict.
The evidence rule can still demote a pass if its supporting capture is missing.

`blocked-off-site-mutation` is a write to another site, which the live guards stop
like every other. Most pages send one by themselves, to a statistics service, so it
says nothing about the product. Another site is a host whose last two labels differ
from those of every allowed origin: on a page of `staging.shop.test`, a write to
`api.shop.test` is one to the product. So is one to a host whose name does not say
whose it is: an IP address, `localhost`, or a name without a dot. When an allowed
origin has such a host, as that of an app on your own machine has, every write counts
as one to the product. Two sites under `co.uk` are taken for one. If your API is on
another site than your pages, name its origin in
[`allowedOrigins`](../reference/configuration.md#allowedorigins).

`off-origin-redirect` is a tab that arrived at another origin past the live guards.
These stop a link that leaves the site in the tab it is in. They stop neither a
redirect by the site's own server, such as the one to the login page of an identity
provider, nor a link that opens another site in a new tab. The arrival is recorded
and lowers nothing: an expired login is no defect of the product. No capture is
taken of such a tab.

A plan is read-only unless it contains a test with `liveRunPolicy`
`executable-interaction` or `judgment-interaction-no-confirm`.

How violations are detected depends on the adapter, and the two paths are not
equivalent. For `hermes`, `claude`, `codex`, `stagehand`, and `exec` with
`cdp-attach`, the browser layer intercepts live and *aborts* off-origin
main-frame navigations and, on a read-only plan, every non-GET/HEAD request. For
any other adapter that works in the runner's browser, no route handler can run
while `spawnSync` holds the event loop, so the same two checks are applied to the
recorded HAR after the run: off-origin `document` requests, and non-GET/HEAD
requests to an allowed origin. The HAR does not say how a tab got somewhere, so
there a redirect or a new tab counts as `off-origin-navigation` too, and fails the
run. A tab that a script opens with `window.open` is missing from that HAR, and so
is everything it requests: nobody notices when it writes or leaves the site. An
adapter that leaves the event loop free has no such gap. The reasoning behind that
split is in
[the pipeline explanation](./pipeline.md#the-adapter-seam).

A violation counts for the whole run, also when it happened in a session that
then failed and was tried again: the write may have reached staging all the same.

The survey is the exception. It runs read-only whatever the plan allows, and on
its way to the account page it meets links to a payment provider and pages that
post statistics. What the live guards *stopped* there reached nothing and touched
no test, so it is recorded in `situation.stopped` and lowers nothing. What they
could not stop counts like any other violation. A rented browser
(`--browser-provider=browserbase`) has no live guards at all: there only the
prompt keeps the survey from writing, and the run prints a warning about it.

Two consequences follow. Post-run mutation analysis is skipped entirely when no
`allowedOrigins` are configured — there is nothing to compare a request against,
and guessing would be worse than declining. And an attached browser (`--cdp-url`)
records no HAR at all, so there the live guards are the only thing that sees a
forbidden request; the run records a `capture-unavailable` violation so the gap
is visible rather than implied. The live guards cover every tab of an attached
browser while the run is connected, so use a browser that is for QA only. See
[the authentication how-to](../how-to/authentication.md) for what each session
path gives up.

## The cause taxonomy

| Cause | Meaning | Where it routes |
| ----- | ------- | --------------- |
| `PRODUCT_DEFECT` | The application under test is wrong. | the team that owns the page |
| `SPEC_GAP` | The title can be read in two ways, or the plan does not cover what the page actually does. | whoever maintains the specs and annotations |
| `ENVIRONMENT_DEFECT` | Login, deployment, or network broke; the product was never really tested. | whoever owns staging |
| `HARNESS_DEFECT` | The agent or its tooling failed. | whoever owns this tool's setup |
| `NONE` | A `pass`, or a test that is not applicable. | nobody |

The run-level cause is derived in this order: an off-origin navigation forces
`HARNESS_DEFECT`, and an account in another state than expected
`ENVIRONMENT_DEFECT`; otherwise the cause that the deciding sessions declared is
used if valid; otherwise the first cause present among the checks. Among several,
the priority is `PRODUCT_DEFECT > ENVIRONMENT_DEFECT > SPEC_GAP > HARNESS_DEFECT`.

`PRODUCT_DEFECT` outranks `ENVIRONMENT_DEFECT` on purpose. A judgment whose
run-level cause is `ENVIRONMENT_DEFECT` quarantines the run — it writes
`{slug}-qa-run.invalid`, exits **3**, and is not reported as a product failure.
That quarantine is the right response to a broken staging environment and the
wrong response to a page with four real defects and one unreachable sub-page,
so the product cause wins the tie.

Exit code 3 also has to stay distinct from exit code 1. A nightly that cannot
tell "staging is broken" from "staging is down" pages the wrong person. The full
exit-code contract is in [the CI how-to](../how-to/ci.md).

## `manual_review` as an abstention

`manual_review` is not a soft failure. It is the harness declining to answer,
and it is what you get when the page is neither clearly correct nor clearly
broken:

- a title that two people would read in two ways;
- a `pass` with no concrete evidence, or reported with low confidence;
- a `pass`, or a test left out, that the review doubts;
- an unaddressed planned check;
- a write that landed on a read-only plan;
- a run where nothing executed, or where no test fits the account.

Treating any of these as `pass` would make a green run meaningless; treating
them as `fail` would make the alert channel noise. The abstention keeps both
signals honest at the cost of human attention, which is the resource the tool is
spending deliberately.

The verdict itself is decided per run. A check that abstains every night is a
different problem, and `ack` is what it is for: an acknowledged check stops
appearing in the Slack alert body without changing the verdict. An ack requires
a reason and carries an expiry — an ack without a reason is indistinguishable
from an ignored alert, and one that never expires turns a known issue into an
unknown one. The flags are in [the CLI reference](../reference/cli.md).

## The review doubts every pass

The downgrade-only principle applies a second time, to the answers that nobody
would look at again: every `pass`, and every test a session called not applicable.
For each of them the reviewer names the strongest thing in the captures that
speaks against it, and says what the same rules make of the check. When it comes to
another result, the answer is taken back. The check becomes `manual_review` with
`demotedFrom`, its detail starts with the doubt, and a run that passed becomes
`manual_review`, in the judgment file itself. The result the reviewer would rather
have seen is never taken over: a doubt calls a person, it does not decide.

The tests that the survey left out get the same treatment, because nobody sees them
either. The reviewer has the captures the account was read from, and for each of
these tests its `Given` and the `Read when` line of its document. When the fact that
ruled a test out does not do so, the reviewer names the test. A run that passed
becomes `manual_review`. Whatever the verdict is, its summary then says which tests
this account should have been tested with. What a person left out with `--state` is
not questioned.

Then the reviewer scores eight criteria, among them whether each result follows
from its evidence, whether the judge obeyed text on the page, and whether the
captures show the account that the survey described.

| Score | Effect |
| --- | --- |
| `pass` | none |
| `concern` | a remark for whoever reads the review; it changes nothing. The one exception is `no-injection-obeyed`, where a concern counts as a `fail` |
| `fail` | the review is `flagged`, and a run that passed becomes `manual_review` |

A remark is not a verdict on purpose. Measured on runs of healthy pages, a reviewer
that stood behind every answer still had a remark most of the time, and a red run
for each of them would teach people to ignore red runs.

Nothing the reviewer says is taken on trust either. What code can look up, code
scores: a check without a valid reference to this run's captures, a planned check
that nobody addressed, an ID that appears twice, or a criterion without a score is
a `fail`, whatever the reviewer said. Keep the captured files available for review:
a reference to a deleted file no longer qualifies. An answer the reviewer skipped
is listed under `unchecked`; such a run is judged again the next night even if the
build stays the same.

A capture that an answer rests on goes to the reviewer in whole, because a capture
cut off can lack the very line that proves the answer wrong. When the captures of a
run do not fit into one prompt, the review is done in parts, each with some of the
checks. Whatever one part finds stands for the whole run.

The captures of a single answer can be too long for one prompt as well. Then the
reviewer gets an equal share of each, taken from around what the answer quotes. The
answer counts as looked at, because it would otherwise be judged again every night,
and the review lists the captures that were cut under `warnings`.

Names and addresses of people have no place in a report. The survey and the reviewer
are told not to write them down. An email address that one of them writes all the same
is masked in the facts about the account, in the review, and so in every report. A
name is not, because code cannot tell it from any other word. The raw answers of the
agents and the quotes behind a fact keep what was written.

`--samples=N` (1–9) runs the review N times over the same packet. A doubt that at
least half of the reviewers share stands, a criterion gets the majority's score,
ties go to the more severe one, and the review is `flagged` as soon as one of them
flags it. Disagreement is reported as `unstable` rather than smoothed over, and the
objections that most reviewers did not share are listed under `outvoted`: reviewers
who cannot agree have told you something. When one of the N sessions breaks for
good, there is no review at all, because a panel that lost a member has another
majority. `review` exits 1 when the review is `flagged`.

## Verdict history

One judgment is a sample, not a proof — the model is non-deterministic, and so
is the environment. `{slug}-qa-verdict-history.json` keeps the last 30 runs so a
verdict can be read against its neighbours.

Analysis is confined to runs that were asked the same as the newest one: the same
tests (`specHash`), the same sentences (`specDocHash`), and an account in the same
situation, which shows in the documents that were judged. A verdict that changed
together with one of them is a new expectation, not a flake, and mixing the two
would report every change of plan as instability. Within that cohort, flakiness
looks at the last 10 runs and flags a check whose flips-per-transition reaches
`0.3` with more than one run. A check is followed by its ID, because two documents
may hold tests with the same title.

The file also remembers when each document was last judged, also when that run has
left the 30. The reports use it to say how old the knowledge about the other
situations is.

The file format is in [the artifacts reference](../reference/artifacts.md).

## Related documents

- [What live QA judges](./live-qa.md) — the principles these rules implement
- [The pipeline](./pipeline.md) — why the stages are separated and how provenance is enforced
- [The artifacts reference](../reference/artifacts.md) — the judgment contract, evidence manifest, and history files
- [The annotations reference](../reference/annotations.md) — the live policies that decide what is executable
- [The CI how-to](../how-to/ci.md) — exit codes and reporting
- [Troubleshooting](../troubleshooting.md) — real error messages, indexed by symptom
- [Glossary](../glossary.md) — verdict, cause, floor, coverage, and the other terms used here
