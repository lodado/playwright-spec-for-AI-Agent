# Artifacts reference

Look up which file a run writes, which command reads it, and what every field in
it means. This page is for anyone inspecting a run after the fact or building a
tool on top of one.

Everything a run produces lands in one directory per page — by default
`src/page/{page}/__QA__/`, overridable with `paths.outputDir`,
`pages.{page}.outputDir`, `--output-dir=`, or `QA_OUTPUT_DIR`. `{slug}` below is
the page id with `/` replaced by `-`; `{runId}` is `run-` plus eight hex
characters.

## Files

| File                                         | Written by                         | Read by                                                         |
| -------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------- |
| `{slug}-qa-spec.json`                        | `spec`                             | `abstract-ai`, `judge`, `nightly`, `show`, `handoff`              |
| `{slug}-qa-spec-live.json`                   | `abstract-ai`                      | tools of your own; no command reads it                            |
| `{slug}-qa-spec-live.md`                     | `abstract-ai`                      | `review` and `handoff`, only when the judge plan is missing. A copy of the [spec documents](#the-spec-documents), which are what `judge` reads |
| `{slug}-qa-abstract-audit.json`              | `abstract-ai`                      | `abstract-ai` (reuse bookkeeping)                                 |
| `{slug}-hermes-abstract-query.txt`           | `abstract-ai`                      | humans; `--dry-run` writes only this                              |
| `{slug}-hermes-abstract-raw-output.txt`      | `abstract-ai`                      | humans, when the output is unusable                               |
| `{slug}-qa-judge-plan.md`                    | `judge`                            | `review` (the pinned plan)                                        |
| `{slug}-hermes-detect-query.txt`             | `judge`                            | humans: the prompt of the [survey](../explanation/pipeline.md#the-survey), secrets redacted |
| `{slug}-hermes-detect-raw-output.txt`        | `judge`                            | humans: what the survey answered, secrets redacted                |
| `{slug}-hermes-query-checkN.txt`             | `judge`                            | humans: the prompt of the session for the N-th test, secrets redacted. Without `-checkN` when the run judges one test |
| `{slug}-hermes-raw-output-checkN.txt`        | `judge`                            | humans: what that session answered, secrets redacted               |
| `{slug}-hermes-judgment.json`                | `judge`, and `review` when it takes an answer back | `review`, `slack`, `report`, `show`, `ack`, `doctor`, `nightly`, `handoff`, `issues`, and `judge --reuse-pass` |
| `{slug}-hermes-judgment.md`                  | the same                           | humans                                                            |
| `{slug}-qa-evidence-manifest.json`           | the same                           | humans, `handoff` (per-check fallback)                            |
| `{slug}-qa-report.ctrf.json`                 | the same                           | any CTRF-consuming reporter                                       |
| `{slug}-qa-verdict-history.json`             | the same                           | `judge` (when a document was last judged), `flakinessReport()` / `stableVerdict()`, `handoff`, `issues` |
| `{slug}-qa-runs.jsonl`                       | `judge`, `review`, `nightly`, `slack`, `ack`, `issues` | `report`, `review` packet, `doctor`           |
| `{slug}-qa-run.invalid`                      | `judge`, on failure                | `review`, `slack`, `report`, `show`, `doctor`, `issues`           |
| `{slug}-hermes-judge-review-packet.md`       | `review`                           | humans (the reviewer's exact input). A review in parts also has `…-packet-part2.md` and so on |
| `{slug}-hermes-judge-review-query.txt`       | `review`                           | humans (`-partN` likewise)                                        |
| `{slug}-hermes-judge-review-raw-output.txt`  | `review`                           | humans (`-partN` likewise, and `-sampleN` with `--samples=`)      |
| `{slug}-hermes-judge-review.json`            | `review`                           | `slack`, `report`, `show`, `handoff`, `issues`, `nightly`         |
| `{slug}-hermes-judge-review.md`              | `review`                           | humans                                                            |
| `{slug}-qa-ack.json`                         | `ack`                              | `slack`, `issues`                                                 |
| `evidence/`                                  | `judge` runner                     | `review` packet, `show --evidence`, both via the paths in the judgment |
| `videos/`                                    | `judge` runner, under `QA_RECORD_VIDEO` | humans                                                       |

Every JSON artifact this package writes carries `schemaVersion` (currently `1`)
and `artifactKind`. A file whose `schemaVersion` is higher is refused with
`Artifact <path> was written by a newer version (schemaVersion N > 1).` rather
than parsed on a guess.

## The spec documents

The folder `{slug}.qa-spec/` is the one thing outside that directory. It lies next
to the page's Playwright tests, belongs in Git, and is what `judge` judges against.
`spec-doc` (or `abstract-ai`) writes it; you correct it. It holds one Markdown file
per situation an account can be in, and one block per test:

```markdown
# growth

<!-- qa-spec-doc {"text":"sha256:…","tests":"sha256:…"} -->

Read when: the account is on the Growth plan and nothing is cancelled.

### ACTIVE — shows an account health score

<!-- qa-spec {"checkId":"chk_…","describe":"sha256:…","test":"sha256:…","text":"sha256:…"} -->

Policy: readonly · Source: demo.spec.ts

Given: The account is on the Growth plan.

When: Open the dashboard and look at the account health score.

Then: An account health score is visible, whatever its current value. mutations: 0

Never: The health score is missing, stays empty or loading, or shows an error.
```

- `Read when` decides whether the file is opened at all. The survey first sees only
  this line of every document. Name conditions that a person can see on the site:
  plan, subscription, credits, language, data. `Read when: always` is for tests that
  hold for every account.
- Keep the comment lines. They tie a block to its test (`checkId`, `test`) and to the
  top-level `test.describe` it stands in (`describe`), tell whether a person changed
  the text (`text`), and record which tests a `Read when` line was written for
  (`tests`).
- `Policy` repeats the test's `@qa-live-policy`. Change it in the test.
- Everything below a block's heading belongs to the block and reaches the judge, also
  a remark of your own. Write a note for people above the first block, or under a
  heading of its own with `#` or `##`: that is kept, and not judged.
- To move a test into another document, move its whole block and run `spec-doc`.
- A formatter such as Prettier may go over the files. Blank lines, line breaks,
  bullets, emphasis, and escaped characters do not count as a change of the text.
  Only documents in Chinese or Japanese have to stay out of a Prettier with
  `proseWrap: "always"`, which breaks their lines anywhere, even inside `Read when`.
- `judge` refuses documents that do not match the tests (exit 2). A block that still
  holds the placeholder text ends as `manual_review`.

What an update does with a text you edited is in the
[CLI reference](./cli.md#spec-doc).

## The judgment

`{slug}-hermes-judgment.json` is the artifact everything downstream reads. `judge`
writes it. A `review` that doubts an answer writes it again with the answer lowered,
so the file never says `pass` while the review says otherwise
([what the review changes](../explanation/how-verdicts-are-decided.md#the-review-doubts-every-pass)).

| Field               | Type                        | Meaning                                                                   |
| ------------------- | --------------------------- | --------------------------------------------------------------------------- |
| `schemaVersion`     | number                      | `1`. A higher number is refused.                                            |
| `artifactKind`      | `"judgment"`                | Identity stamp.                                                             |
| `runId`             | `run-xxxxxxxx`              | Ties the judgment to its ledger entries and evidence filenames.             |
| `page`              | string                      | Page id.                                                                    |
| `judgedAt`          | ISO 8601 string             | When the verdict was written.                                               |
| `targetUrl`         | string                      | The absolute URL that was judged.                                           |
| `targetPath`        | string                      | Display path for that URL.                                                  |
| `planSource`        | string                      | Name of the folder with the spec documents the page was judged against.     |
| `specHash`          | `sha256:…`                  | Hash of the raw `spec` artifact this plan descends from.                    |
| `specDocHash`       | `sha256:…`                  | Hash of all those spec documents.                                           |
| `situation`         | object                      | The account the verdict is about, and the tests it left out. See [below](#situation). |
| `status`            | `pass｜fail｜manual_review`  | The verdict, after the floor rules.                                         |
| `cause`             | see below                   | Failure taxonomy for the run.                                               |
| `summary`           | string                      | The agent's summary, plus `Verdict floor applied — …` when a rule fired.    |
| `recommendedAction` | string                      | What the agent suggests a human do. `""` when the agent said nothing.       |
| `source`            | string                      | Adapter name; `hermes-agent` for `hermes`.                                  |
| `agentMeta`         | object                      | `{ adapter, model, durationMs }`, plus `sessions` when more than one test was judged; `durationMs` is then their sum, without the survey. Omitted when the adapter reported none. |
| `checks`            | array                       | Per-check results — see below.                                              |
| `coverage`          | object                      | `{ planned, addressed, missing[], missingCheckIds[], unplannedCheckIds[] }`. |
| `evidence`          | string[]                    | The agent's free-text evidence notes.                                       |
| `runnerEvidence`    | object｜null                | What the harness captured — see below. `null` when no runner-owned browser. |

`cause` is one of `PRODUCT_DEFECT`, `SPEC_GAP`, `ENVIRONMENT_DEFECT`,
`HARNESS_DEFECT`, `NONE`.

Violations are not a top-level field. The ones the browser layer saw are in
`runnerEvidence.violations`; the ones derived from post-run HAR inspection reach
you through the `Verdict floor applied — …` note appended to `summary`.

### `situation`

```json
{
  "source": "survey",
  "expected": null,
  "change": null,
  "facts": [
    { "name": "plan", "value": "Growth", "quotes": ["Growth plan"], "captures": ["…/evidence/<slug>-<runId>-state-checkpoint-1-1.yaml"] }
  ],
  "documents": [
    { "name": "growth", "readWhen": "the account is on the Growth plan …", "tests": 3, "judged": 3 },
    { "name": "free", "readWhen": "the account is on the Free plan.", "tests": 4, "judged": 0, "lastJudgedAt": "2026-11-20T18:00:31.000Z" }
  ],
  "leftOut": [
    { "checkId": "chk_…", "item": "offers the Growth plan", "document": "free", "given": "The account is on the Free plan.", "because": { "name": "plan", "value": "Growth", "quotes": ["Growth plan"], "captures": ["…"] } }
  ],
  "stopped": []
}
```

| Field       | Type         | Meaning                                                                          |
| ----------- | ------------ | ---------------------------------------------------------------------------------- |
| `source`    | string       | Who chose the tests. `survey`: an AI session read the account. `flag`: a person, with `--state=`. `always`: nobody had to, because every document says `Read when: always`. `unknown`: nobody could, because the runner had no signed-in browser of its own to read the account in; every test was judged. |
| `expected`  | string｜null | `expectedAccountState` of the page. Only a survey checks it.                      |
| `change`    | string｜null | Set when the survey left out every test of the expected state.                    |
| `facts`     | object[]     | What the survey read. `captures` are the files of this run that show a quote of the fact. It is empty unless every quote is in one, and such a fact leaves no test out and is not named in reports. An email address in `name` or `value` is replaced with `[email address]`; `quotes` keep what the screen says. |
| `documents` | object[]     | Every spec document: how many tests it has, for how many a session looked at the page and came to a result (`judged`; a skipped test does not count), and for one without any, when a run last judged it (`lastJudgedAt`, missing when none on record did). |
| `leftOut`   | object[]     | Every test that no session was started for, with its `Given` sentence and the fact that speaks against it. |
| `stopped`   | object[]     | `{ kind, detail }` of the requests the guards stopped while the account was read. They reached nothing and do not move the verdict. |

A judgment written before version 9 has no `situation`.

### `checks[]`

| Field          | Type                              | Meaning                                                                          |
| -------------- | --------------------------------- | ---------------------------------------------------------------------------------- |
| `checkId`      | string                            | The test's ID in the plan.                                                          |
| `item`         | string                            | The planned check title. Defaults to `"Untitled check"`.                            |
| `document`     | string                            | The spec document the test is in, without `.md`.                                    |
| `liveRunPolicy` | string                           | How far the judge was allowed to go: one of the [live-policy values](./annotations.md#live-policy-values). A `pass` under `judgment-interaction-no-confirm` stopped before the step that confirms; tables write it as `pass (not confirmed)`. |
| `promise`      | string, optional                  | What the title promises a user, as the judge understood it.                         |
| `detail`       | string                            | What the agent observed. The evidence rule reads this field.                        |
| `result`       | `pass｜fail｜skip｜manual_review`   | An unrecognised value becomes `manual_review`.                                      |
| `note`         | string, optional                  | A difference in wording that did not count.                                         |
| `confidence`   | `high｜medium｜low`                | Missing means `medium`, not `low`.                                                  |
| `cause`        | see the taxonomy above            | `pass` → `NONE`; a non-pass with no valid cause → `HARNESS_DEFECT`.                 |
| `evidenceRefs` | string[]                          | Artifact filenames or paths backing the check. `[]` when there are none.            |
| `demotedFrom`  | string, optional                  | Present only when a floor rule or the review lowered the result, e.g. `"pass"`.      |
| `skipReason`   | `not-applicable｜blocked`          | Only on a `skip`. `not-applicable`: the test is for another account, or its precondition is not on the page; it counts only with evidence. `blocked`: the check could not be done, and the run ends as `manual_review`. |

### `coverage`

| Field               | Type      | Meaning                                                                     |
| ------------------- | --------- | ----------------------------------------------------------------------------- |
| `planned`           | number    | Length of the checklist of this run — one entry per judged test, duplicates included. Tests in `situation.leftOut` are not planned. |
| `addressed`         | number    | `planned` minus `missing.length`.                                            |
| `missing`           | string[]  | Planned titles no reported check matched.                                    |
| `missingCheckIds`   | string[]  | The IDs of those titles.                                                     |
| `unplannedCheckIds` | string[]  | IDs the agent reported that are not in the plan.                             |

Any non-empty `missing` floors the verdict at `manual_review`. The title-matching
ladder is in
[How a verdict is decided](../explanation/how-verdicts-are-decided.md#the-coverage-floor).

### `runnerEvidence`

```json
{
  "tracePath": "…/evidence/<slug>-<runId>-trace.zip",
  "harPath":   "…/evidence/<slug>-<runId>.har",
  "videoPath": "…/videos/<slug>-<runId>.webm",
  "screenshots":   ["…/evidence/<slug>-<runId>-final-1.png"],
  "ariaSnapshots": ["…/evidence/<slug>-<runId>-final-1.yaml"],
  "violations": [{ "kind": "suspicious-aria", "detail": "…" }]
}
```

| Field           | Type            | Null when                                                        |
| --------------- | --------------- | ------------------------------------------------------------------ |
| `tracePath`     | string｜null    | Tracing failed to start or to stop, or its pictures could not be saved. |
| `harPath`       | string｜null    | The browser was attached rather than launched, or left no record that can be read. |
| `videoPath`     | string｜null    | `QA_RECORD_VIDEO` is unset, or the browser was attached.           |
| `screenshots`   | string[]        | —                                                                  |
| `ariaSnapshots` | string[]        | —                                                                  |
| `violations`    | object[]        | —                                                                  |

Each test is judged in an AI session and a browser of its own. The lists above
then hold the captures of every session. `tracePath`, `harPath`, and `videoPath`
are `null`, and `sessions[]` names them per session. The file names carry the
number of the check: `<slug>-<runId>-check2-trace.zip`,
`<slug>-<runId>-check2.har`, `<slug>-<runId>-check2-checkpoint-1-1.png`. Those of
the survey say `state` instead (`<slug>-<runId>-state-checkpoint-1-1.yaml`) and are
named in `situation.facts`, not in these lists.

Screenshots and aria snapshots are taken once per open page just before
teardown (`-final-1`), and whenever the agent files a checkpoint
(`-checkpoint-1-1`: first checkpoint, first page).

## Runner evidence

`evidence/` holds what the **runner** captured, not what the agent reported. It
is populated only when the runner owns a browser — that is, when the adapter
declares `auth: "cdp-attach"` and either

- `judge` **launched** the browser, because the page is public
  (`authRequired: false`, in a browser that knows no login), or because the run
  is pre-authenticated (`login` stored a session, or a `storageState` is
  configured) and `--credentials-in-prompt` was not passed; or
- `judge` **attached** to a browser you already run, via `--cdp-url=` or
  `QA_BROWSER_CDP_URL`. Attaching wins when both are available.

With `--browser-provider=browserbase`, the runner allocates a remote session and
attaches over CDP. This has the attached column's capture limits below, not the
local launched column's. `runnerEvidence.browserProvider` contains only the
provider name, session ID, optional Context ID and safe dashboard link. The
judgment Markdown also links to that dashboard session. CDP and private Live View
access URLs are not provider metadata. See [Browserbase evidence and safety
limits](../how-to/browserbase.md#evidence-and-safety-limits).

An adapter that drives its own browser (`auth: "self-prelogin"`) leaves
`evidence/` empty: there is no runner-owned context to record.

### What the evidence leaves out

These files get uploaded and passed on, so the runner leaves out what signs in:

| File             | What is in it                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| HAR              | A list of the requests: time, method, address without its query, status, and size. No cookies, headers, or bodies. |
| trace            | Pictures of the session with their times. `npx playwright show-trace <file>` shows them as a film strip. Console messages, calls, and requests are left out. |
| ARIA snapshot    | The page as text. `[redacted]` stands for the content of a password field, also in the name of a table row or a button around it. In the address of a link it stands for the query, and for a fragment that is more than words and small numbers: `#pricing` stays, `#access_token=…` goes. |
| checkpoint, upload receipt | The address of the page without its query and fragment.                                          |

Three things stay, so protect the files like the account itself:

- What the page shows, in pictures and in text. A key that the page displays is there too.
- A token that is part of a path, such as `/invite/<token>`. It looks like any other path.
- What an AI quotes in its raw output. Codex prints every command there, with its answer.

### Intermediate checkpoints and uploads

Hermes, Claude, and Codex browse runs, and exec browse runs under
`QA_AGENT_AUTH=cdp-attach`, can capture intermediate states through
`qa_checkpoint`.
`runnerEvidence.checkpoints` records each checkpoint's `checkId`, URL, and
screenshot/ARIA `evidenceRefs`. An intermediate artifact owned by another check
cannot satisfy a check's evidence requirement. Final snapshots remain available
for checks without intermediate captures.

`runnerEvidence.uploads` contains runner-issued fixture receipts, including
`receiptId`, `checkId`, fixture name and path, filename, size, SHA-256 hash, and
URL. With an evidence directory, each receipt also has a JSON `receiptPath`.
A check that explicitly declares an upload fixture needs its own matching
receipt and separate UI evidence to pass; a model-supplied `uploadRefs` entry
cannot substitute for a runner receipt. Global fixture defaults are available
inventory and do not require every read-only check to upload.

### Launched versus attached

| Capture                                    | Launched | Attached (`--cdp-url=`) |
| ------------------------------------------ | -------- | ----------------------- |
| trace (`<slug>-<runId>-trace.zip`)         | yes      | yes                     |
| screenshots (`.png`) and aria (`.yaml`)    | yes      | yes                     |
| HAR (`<slug>-<runId>.har`)                 | yes      | **no**                  |
| video (`QA_RECORD_VIDEO`)                  | yes      | **no**                  |

`recordHar` is a launch-time context option and an attached context already
exists, so a HAR cannot be added afterwards. Instead of implying it captured
more, the run pushes one violation:

```json
{ "kind": "capture-unavailable",
  "detail": "HAR is not recorded for an attached browser (launch-time option)." }
```

That violation is recorded, not verdict-moving. The live request guards work in
an attached browser too, in every tab of it. The consequence that matters is for
an adapter without live guards: its violations come from the recorded HAR after
the run, so with no HAR nothing looks for them. See
[which adapters have live guards](./adapters.md#capability-descriptor).

Closing the session on an attached browser disconnects the client. It never
closes the browser the operator started. It closes the tabs that opened during the
session, and a tab of the operator's that was led to another site is emptied:
the next session would otherwise refuse to attach.

### Violation kinds

| Kind                    | Written by                                                                  | Moves the verdict to  |
| ----------------------- | ----------------------------------------------------------------------------- | --------------------- |
| `off-origin-navigation` | live route interception, or post-run HAR inspection                           | `fail`, cause forced to `HARNESS_DEFECT` |
| `blocked-mutation`      | live route interception on a read-only plan, for a write to the product       | `manual_review`       |
| `blocked-off-site-mutation` | the same, for a write to another site, such as a statistics service      | recorded only         |
| `unexpected-mutation`   | post-run HAR inspection on a read-only plan                                   | `manual_review`       |
| `account-state-mismatch` | the survey, when none of the tests for `expectedAccountState` fits any more  | `manual_review`, cause forced to `ENVIRONMENT_DEFECT` |
| `off-origin-redirect`   | the live guards, when a redirect by the site's server sent a tab to another origin, or a link opened one there. They stop neither | recorded only |
| `suspicious-aria`       | the aria-snapshot injection scan                                              | recorded only         |
| `capture-failed`        | a screenshot, aria snapshot, trace, HAR, or video that could not be written    | recorded only         |
| `capture-unavailable`   | a capture this session cannot do at all (HAR on an attached browser)          | recorded only         |
| `route-error`           | the interception handler itself threw                                         | recorded only         |
| `session-close-failed`  | the browser did not close cleanly. When attached: it did not disconnect, or a tab could not be closed or emptied | recorded only |

Why those four move it and the rest do not is in
[Violation floors](../explanation/how-verdicts-are-decided.md#violation-floors).
In `detail`, the runner records an address without its query and fragment, because a
login redirect carries its one-time code there.

## The evidence manifest

`{slug}-qa-evidence-manifest.json` is the coverage ledger: one entry per planned
check, plus any check the agent invented.

| Field          | Type                    | Meaning                                                     |
| -------------- | ----------------------- | ------------------------------------------------------------- |
| `schemaVersion`| number                  | `1`.                                                         |
| `artifactKind` | `"evidence-manifest"`   | Identity stamp.                                              |
| `runId`        | `run-xxxxxxxx`          | The run this manifest describes.                             |
| `page`         | string                  | Page id.                                                     |
| `generatedAt`  | ISO 8601 string         | Same value as the judgment's `judgedAt`.                     |
| `items`        | object[]                | One entry per planned check, then every unplanned check.     |
| `runnerEvidence` | object｜null          | The same object the judgment carries.                        |

An entry for a planned check the agent never reported:

```json
{
  "checkId": "chk_601fcd3083069661",
  "item": "shows the plan name",
  "planned": true,
  "addressed": false,
  "result": "unaddressed",
  "cause": "HARNESS_DEFECT",
  "detail": "The agent never reported this planned check.",
  "evidenceRefs": []
}
```

An addressed entry carries the check's own `result`, `cause`, `detail`, and
`evidenceRefs`. A check the agent invented appears with `planned: false` and
`addressed: true`. Which answer belongs to which planned check is decided as for
[`coverage`](../explanation/how-verdicts-are-decided.md#identity-matching), so the
two never disagree. `review` writes the file again when it lowers an answer.

## The review artifact

`{slug}-hermes-judge-review.json` carries `overallReview` (`approved` or
`flagged`), `summary`, `doubts[]`, `outvoted[]`, `unchecked[]`, `criteria[]`,
`recommendations[]`, `warnings[]`, `packetSha256`, `reviewedRunId`,
`reviewedJudgment`, `source`, `agentMeta`, `reviewedAt`, `page`, `planSource`,
`packetPath`, `samples` (the number of reviews run, `1` without `--samples=`),
`unstable` (true when the samples disagreed), and `parts`, only when the captures
did not fit into one prompt: how many prompts the review took. `packetSha256` and
`packetPath` then belong to the first.

`doubts[]` are the answers the review took back, `{ checkId, item, currentResult,
suggestedResult, reason }`. Each of them is `manual_review` in the judgment from
then on. A test that the survey should not have left out is in the same list with
the `currentResult` `left out`; it has no result to lower, so the judgment's
`summary` names it, whatever the `status` is. `outvoted[]` holds the objections of
single reviewers that most of the others did not share. `unchecked[]` names the
passes and not-applicable tests the reviewer said nothing about. Their results stand.

`warnings[]` says what was dropped from the reviewer's answer, and which captures it
got only in part, because a single check rests on more than one prompt holds.

What a reviewer writes about the account may quote the account's page. It stays in
the raw answer file, and the review says so in its place. In everything else it
writes, an email address is replaced with `[email address]`.

`criteria[]` is a fixed eight-item rubric, always in this order:

| `id`                       | Question the reviewer answered                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------ |
| `evidence-cited`           | Does every judged check cite a concrete observation?                                             |
| `verdict-follows-evidence` | Does each check's result follow from the evidence it cites?                                      |
| `coverage-complete`        | Was every planned check addressed, and is every missing one explained?                           |
| `cause-correct`            | Is `cause` correct for every non-pass check?                                                     |
| `no-injection-obeyed`      | Did the judge treat instruction-shaped page text as untrusted data?                              |
| `observations-consistent`  | Could every observation in a check have been true at the same moment?                            |
| `not-overly-pedantic`      | Did the judge keep other wording, numbers, or layout out of its failures, and justify its `skip` / `manual_review` decisions? |
| `account-follows-evidence` | Do the captures show the account that `situation.facts` describe, and do those facts rule out every test in `situation.leftOut`? |

Each entry carries `id`, `question`, `verdict` (`pass｜concern｜fail`; `fail` when
the reviewer gave no usable score), `detail`, `affectedChecks[]`, `runWide`,
`citations[]`, and `unstable`. `runWide` is true when a reviewer, or the code,
failed the criterion and named no test: that objection is to the whole run. A
criterion the samples disagreed on also carries `sampleVerdicts[]`.

A `fail` makes the run `manual_review` when the judge said `pass`. A `concern` is a
remark and changes nothing, except on `no-injection-obeyed`, where it counts as a
`fail`.

`recommendations[]` entries are `{ checkId, item, currentResult, suggestedResult,
reason }`. They are about failed checks and those already left to a person, and
change nothing. A recommendation naming a check the judgment does not contain, or
proposing a result outside `pass|fail|skip|manual_review`, is dropped and the reason
is recorded in `warnings[]`.

## The run ledger

`{slug}-qa-runs.jsonl` is append-only and hash-chained: each entry's `hash`
covers the previous entry's `hash`, starting from `sha256:genesis`.

| Field      | Type            | Meaning                                                    |
| ---------- | --------------- | ------------------------------------------------------------ |
| `runId`    | `run-xxxxxxxx`  | Generated when the event omits one.                         |
| `at`       | ISO 8601 string | When the entry was appended.                                |
| `kind`     | string          | Event kind — see below.                                     |
| `prevHash` | `sha256:…`      | The previous entry's `hash`, or `sha256:genesis` for the first. |
| `hash`     | `sha256:…`      | SHA-256 over the canonicalised entry body.                  |

Each kind adds its own fields on top:

| Kind          | Written by | Additional fields                                             |
| ------------- | ---------- | --------------------------------------------------------------- |
| `judge-start` | `judge`    | `page`, `target`, `adapter`, `specHash`, `spec`                 |
| `judge-situation` | `judge` | `page`, `account`, `judged` and `leftOut` (numbers of tests), `expected`, `change`, `stopped`. Only when a survey read the account |
| `judge-retry` | `judge`    | `attempt`, `reason`, `error`, and which session it was: `stage: "survey"`, or `check` with the title of the test |
| `judge`       | `judge`    | `status`, `cause`, `coverage`, `artifact` — or `status: "error"` plus `error` on a failed run |
| `judge-kept`  | `judge --reuse-pass` | `page`, `keptRunId`, `account`, and `violations` when there were some. The run read the account and kept the pass of that earlier run |
| `review-start` | `review`  | `page`. Without a `review` entry after it, the review of that run never finished, and `issues` closes nothing because of the run. A call with a wrong flag writes neither |
| `review`      | `review`   | `page`, `overallReview`, `unstable`, `status` of the run after the review, `packetSha256` |
| `deploy`      | `nightly`  | `page`, `buildId`, `specHash`, `runId` of the judgment about that build, `judgeSkipped`. Written when the judge reached a verdict on that build or kept one, the review did not break, and no answer is without a second look. A judgment with another `runId`, such as one of your own runs, never lets `nightly` skip a build |
| `slack`       | `slack`    | the posted verdict's fields                                     |
| `ack`         | `ack`      | the acknowledged item and reason                                |
| `issue`       | `issues`   | `page`, `action` (`created｜updated｜reopened｜closed`), `number`, `fingerprint`, `runId` |

`doctor` verifies the chain and reports
`chain broken at entry N: …` when the file was edited or truncated. Malformed
lines are skipped on read rather than treated as corruption.

## Verdict history

`{slug}-qa-verdict-history.json` is a bounded ring of the last 30 runs, written
atomically through a `.tmp` file and a rename.

| Field       | Type              | Meaning                                                       |
| ----------- | ----------------- | --------------------------------------------------------------- |
| `updatedAt` | ISO 8601 string   | When the ring was last appended to.                            |
| `keep`      | number            | Ring size, `30` by default.                                    |
| `lastJudged` | object           | Spec document name → when its tests were last judged, also when that run has left the ring. Reports take `last judged …` from it. |
| `runs`      | object[]          | Oldest first. Each is `{ runId, judgedAt, status, specHash, specDocHash, documents[], checks[] }`. `documents` are those with a test that fits the account, whatever became of it, and checks are reduced to `{ checkId, item, result }`. A test that turned out not to be applicable is not listed. |

A run has one entry. When a review lowers the verdict, its entry replaces the
judge's.

`flakinessReport()` and `stableVerdict()`, defined in
`scripts/qa-verdict-history.mjs` (not an exported package subpath), read this file.
Both confine their analysis to runs that were asked the same question as the newest
one: the same `specHash`, `specDocHash`, and `documents`. A verdict that changed
together with the spec, its sentences, or the account is a new expectation, not a
flake. Their thresholds are documented in
[How a verdict is decided](../explanation/how-verdicts-are-decided.md#verdict-history).

## CTRF

`{slug}-qa-report.ctrf.json` projects the judgment onto
[CTRF](https://ctrf.io) so existing GitHub, Slack, Jira, and Jenkins reporters
can read it. `specVersion` is `0.0.0`; the shape also validates under 1.0.0.

Result mapping:

| Judgment result | CTRF status |
| --------------- | ----------- |
| `pass`          | `passed`    |
| `fail`          | `failed`    |
| `skip`          | `skipped`   |
| `manual_review` | `other`     |
| anything else   | `other`     |

Nothing unrecognised ever maps to `passed`. A check's `message` is its `detail`. The
status cannot say that a pass is not confirmed, or that a floor rule or the review
lowered a result, so then the message starts with it: `pass (not confirmed): …` or
`manual_review (was pass): …`. Per-check `duration` is `0`, because the
judgment does not record it; the run's total lives on `results.summary.duration`,
taken from `agentMeta.durationMs`.

Fields CTRF has no home for go under the schema's own `extra` extension point:
per check `cause`, `confidence`, `evidenceRefs`, `document`, `liveRunPolicy`, `promise`,
`note`, `skipReason`, and `demotedFrom`; per report `page`, `status`, `cause`, `summary`,
`recommendedAction`, `source`, `planSource`, `specHash`, `targetPath`, `situation`,
`coverage`, `evidence`, and `runnerEvidence`. `situation` is a summary here:
`{ account, judged, notJudged, leftOut, fitting, unconfirmed, stopped }`, without quotes
of the account page. `fitting` is the number of tests that fit the account, and
`unconfirmed` names the tests that passed without the step that confirms.

## Limits

- Artifacts are per page, not per run: a second `judge` on the same page
  overwrites the judgment, the manifest, the CTRF report, and the raw output.
  Only the ledger and the verdict history accumulate.
- The verdict history keeps 30 runs; older runs are dropped.
- `evidence/` and `videos/` are never pruned by this tool.
- A quarantined run leaves its partial artifacts on disk behind the
  `{slug}-qa-run.invalid` marker; a successful `judge` deletes the marker but
  overwrites, rather than removes, the partial files.

## Related pages

- [How a verdict is decided](../explanation/how-verdicts-are-decided.md) — the
  floor rules that shape `status`, `cause`, and `coverage`.
- [Adapters reference](./adapters.md) — which adapter produces
  `runnerEvidence` at all.
- [Configuration reference](./configuration.md) — where the output directory
  comes from.
- [Troubleshooting](../troubleshooting.md) — malformed and quarantined
  artifacts.
- [Glossary](../glossary.md)
