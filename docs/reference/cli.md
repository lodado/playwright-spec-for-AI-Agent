# CLI reference

Every command of `playwright-spec-for-ai-agent`, with its own flags, defaults,
inputs, outputs, and exit codes. Written for an operator or a CI author who
already knows what the pipeline does and needs the exact invocation.

For what the stages mean, read
[the pipeline explanation](../explanation/pipeline.md). For a first run, follow
[Get started](../get-started.md).

## Invocation

```
npx playwright-spec-for-ai-agent <command> [options]
```

Nine pipeline commands run in this order: `spec-doc` (`spec` and `abstract-ai`
in one step), `login`, `judge`, `review`, `slack`, `issues`, and `nightly`, which
runs the others. Seven operator commands inspect or rehearse a project:
`doctor`, `show`, `report`, `handoff`, `ack`, `benchmark`, `demo`.

Two conventions apply to every command:

- Each command also accepts the [global options](#global-options). The tables
  below list only that command's own flags.
- Artifacts are written to the page's output directory and prefixed with the
  page slug: page `dashboard` writes `dashboard-hermes-judgment.json`. The
  tables write this as `<page>-hermes-judgment.json`. See
  [Artifacts](./artifacts.md) for each file's contents.

Flags take their value with `=` (`--page=pricing`). The router also accepts the
space-separated form (`--page pricing`) for the flags it lists in `VALUE_FLAGS`
and rewrites them before spawning the stage script; see
[Router and stage-script drift](#router-and-stage-script-drift) for the flags it
does not rewrite.

## spec-doc

Reads a page's annotated Playwright tests and writes, or updates, its
[spec documents](./artifacts.md#the-spec-documents): one folder per page, one
document per top-level `test.describe`, one block per test. Tests outside a
`describe` share one document per file. A `Read when` line at the top of each
document says for which account it counts. The command runs `spec` and then
`abstract-ai`. Read the documents, correct them, and commit them — `judge` judges
against them and nothing else.

| Option                          | Default | Required | Effect                                                                  |
| ------------------------------- | ------- | -------- | ------------------------------------------------------------------------ |
| `--page=<slug>`                 | —       | yes      | Page id.                                                                |
| `--spec-dir=<path>`             | config  | no       | Folder of the page's Playwright tests, and of the documents.             |
| `--on-conflict=<keep\|rewrite>` | unset   | no       | What happens to a block that a person edited and whose test changed.    |
| `--force`                       | off     | no       | Write every block again, not only new and changed ones.                 |
| `--dry-run`                     | off     | no       | Write the prompt and stop before calling the agent.                     |
| `--allow-missing-fixtures`      | off     | no       | As for `spec`.                                                          |

An update writes a block for each new or changed test, drops the block of a
deleted test, and leaves the other blocks as they are. A test that only moved to
another file keeps its sentences. One that got another `@qa-scenario` id counts as
changed, because its sentences are about another account. A test with a new title is
a new test, because the title is what its block was written from.

A block stays in the document it is in, also when you put it there. Only a test that
moved into another `test.describe`, or into one with the same title in another file,
takes its block to the document of that `describe`.

The update never replaces sentences that you edited without being told to. When a
block you edited belongs to a test that changed, the command writes nothing, names
the block, and exits 2:

- `--on-conflict=keep` keeps your sentences and marks them as reviewed for the
  new test. When the test's policy changed, adapt the block and its `Policy`
  line first.
- `--on-conflict=rewrite` has the agent write them again.

When its test is gone, the block cannot stay. Copy the sentences you still need,
delete the block, and run the command again. A document that somebody changes while
the agent writes also stops the run with exit 2, and nothing is written.

The `Read when` line of a document is written again when its tests change, also
when you accepted it as it was. The command then prints the old line next to the
name of the document, so check the new one. A line you edited yourself always
stays, whatever you pass, and the command names it when the tests below it changed.
A document without a test left is deleted, unless it holds something you wrote.

Reads and writes: as `spec` and `abstract-ai` below.

Exit codes: 0 when the documents are up to date. 2 for usage errors and for a
conflict. 3 and 4 as for `abstract-ai`.

## spec

Parses `@qa-scenario` annotations in a page's spec directory into two JSON
artifacts. Never runs Playwright.

| Option                     | Default | Required | Effect                                                                 |
| -------------------------- | ------- | -------- | ---------------------------------------------------------------------- |
| `--page=<slug>`            | —       | yes      | Page id. Missing `--page=` exits 2.                                    |
| `--allow-missing-fixtures` | off     | no       | Warn instead of failing when a `@qa-fixture` file does not exist.      |

Reads: every `*.spec.ts` in the resolved spec directory that carries a
`@qa-scenario` line and no `@qa-live-skip: true` line.

Writes: `<page>-qa-spec.json`, carrying the `specSourcesHash`, `parserVersion`,
`excluded`, and `unparsedTestCount` stamps that `abstract-ai` and `judge` compare
against.

Exit codes: 0 on success. 2 when `--page=` is missing, the spec directory does
not exist, a `@qa-fixture` file is missing, a test carries no
`@qa-live-policy`, or an annotation names an unknown policy.

Annotation syntax lives in [Annotations](./annotations.md).

## abstract-ai

The second half of `spec-doc`: sends new and changed tests to the AI agent, which
writes their Given/When/Then/Never blocks and the `Read when` line of each new
document. The agent receives each test's title, its annotations, and its Playwright
code. The title is the authority; the code is reference for what the title leaves
open. When everything is up to date, no agent is called.

| Option                          | Default | Required | Effect                                                  |
| ------------------------------- | ------- | -------- | -------------------------------------------------------- |
| `--page=<slug>`                 | —       | yes      | Page id.                                                |
| `--dry-run`                     | off     | no       | Write the prompt and stop before calling the agent.     |
| `--force`                       | off     | no       | Write every block again.                                |
| `--on-conflict=<keep\|rewrite>` | unset   | no       | As for `spec-doc`.                                      |

Reads: `<page>-qa-spec.json`, the test files it was made from, and the existing
spec documents.

Writes: the folder `<page>.qa-spec/` next to the tests, and in the output directory
`<page>-qa-spec-live.json`, `<page>-qa-spec-live.md`,
`<page>-qa-abstract-audit.json`, `<page>-hermes-abstract-query.txt`,
`<page>-hermes-abstract-raw-output.txt`.

Exit codes: 0 when the documents are up to date. 2 for usage errors and conflicts.
3 when the agent CLI, model, or provider key is missing. 4 when the agent ran
but returned output the harness cannot use.

## login

Opens a headed browser on the staging login page so an operator signs in once.
`judge` then reuses that browser profile and needs no credentials.
With `--browser-provider=browserbase`, prints a private remote Live View link
instead and saves verified Context metadata. See [Browserbase](../how-to/browserbase.md).

| Option                | Default    | Required | Effect                                                                              |
| --------------------- | ---------- | -------- | ------------------------------------------------------------------------------------ |
| `--channel=<name>`    | bundled Chromium | no | Launch real Chrome or Edge (`chrome`, `msedge`). Providers that block automated browsers are likelier to accept it. |
| `--attach`            | off        | no       | Print the recipe for attaching to a browser you already run, then exit 0.           |
| `--base-url=<url>`    | `STAGING_QA_BASE_URL`, else config | no | Staging origin.                                              |
| `--login-path=<path>` | `STAGING_QA_LOGIN_PATH`, else config, else `/login` | no | Login page path.                                     |
| `--browser-provider=<name>` | `QA_BROWSER_PROVIDER`, else `local` | no | `local` or `browserbase`. |
| `--browserbase-profile=<name>` | `QA_BROWSERBASE_PROFILE`, else `default` | no | Remote Context account scope. |
| `--browserbase-timeout=<seconds>` | `QA_BROWSERBASE_TIMEOUT_SECONDS`, else `600` | no | Remote session timeout, `60..21600`. |
| `--success-url=<url-or-path>` | unset | one success condition for Browserbase | Same-origin post-login URL, without query. |
| `--success-selector=<selector>` | unset | one success condition for Browserbase | Visible authenticated marker. Both conditions must match when both are set. |

Reads: for Browserbase, scoped metadata from `.private/qa-browserbase-contexts.json`.

Writes: a persistent browser profile at `.private/qa-browser-profile`,
owner-only. The command stores it only after the profile gains a session
cookie — Chromium creates the directory the moment the window opens, so its
existence proves nothing. Browserbase instead writes verified Context metadata
to `.private/qa-browserbase-contexts.json` with owner-only permissions.

Exit codes: 0 when a session was stored, or after `--attach` printed the
recipe. 3 when the browser window closed without any new session cookie.

The three session paths, and when to pick each, are in
[Authenticate a run](../how-to/authentication.md).

## judge

Opens the target page in a browser through the AI agent and judges the live DOM
against the page's [spec documents](./artifacts.md#the-spec-documents). When some of
them count only for certain accounts, an AI session reads the account first, writes
nothing, and picks the tests that fit it. Each of those is judged in an AI session
and a browser of its own, one after the other. The run's verdict is the worst of
them.

| Option                                    | Default  | Required | Effect                                                                                     |
| ----------------------------------------- | -------- | -------- | ------------------------------------------------------------------------------------------- |
| `--page=<slug>`                           | —        | yes      | Page id.                                                                                   |
| `--target-path=<path>`                    | config   | no       | Staging path. Wins over `pages.{page}.pageUrl` and `pages.{page}.targetPath`.             |
| `--base-url=<url>`                        | `STAGING_QA_BASE_URL`, else config | no | Staging origin.                                                          |
| `--login-path=<path>`                     | `STAGING_QA_LOGIN_PATH`, else config, else `/login` | no | Login page path.                                        |
| `--email=<address>`                       | `STAGING_QA_EMAIL` | no | Staging account email. Unused when a session path is configured.                       |
| `--password=<secret>`                     | `STAGING_QA_PASSWORD` | no | Staging account password. Unused when a session path is configured.                 |
| `--auth-required=false`                   | `true`   | no       | Skip login for a public target page.                                                       |
| `--credentials-in-prompt`                 | off      | no       | Legacy: embed credentials in the agent prompt instead of using the login session.          |
| `--expected-subscription-status=<status>` | config   | no       | The account state this page is meant to be tested in, uppercased. `--expected-account-state=` is the current name. When none of its tests fits the account any more, the run exits 3. Only a session that reads the account can tell: a page whose documents are all read `always`, and a run with `--state=`, check nothing and say so. |
| `--state=<id>`                            | read from the account | no | Judge the tests of this account state and the `@qa-always-run` ones, without reading the account. Must be a `@qa-scenario` id of the page. |
| `--reuse-pass`                            | off      | no       | Read the account, then keep the last verdict instead of judging, if it is a pass for the same target, tests, and sentences that covers every test which fits the account. `nightly` sets it when the build did not change. |
| `--expected-plan=<plan>`, `--account-notes=<text>` | config | no | Accepted, but without effect: no prompt has them.                                         |
| `--cdp-url=<url>`                         | `QA_BROWSER_CDP_URL` | no | Judge through a browser you already run and signed into. Use one that is for QA only: the request guards cover all of its tabs, and a tab that opens during a test is closed after it. |
| `--browser-provider=<name>` | `QA_BROWSER_PROVIDER`, else `local` | no | `browserbase` requires a CDP-capable adapter and rejects explicit CDP/credential-prompt conflicts. |
| `--browserbase-profile=<name>` | `QA_BROWSERBASE_PROFILE`, else `default` | no | Reuse this account's scoped Context, unless storageState is configured. |
| `--browserbase-timeout=<seconds>` | `QA_BROWSERBASE_TIMEOUT_SECONDS`, else `600` | no | Remote session timeout, `60..21600`. |
| `--fail-on=<mode>`                        | `fail`   | no       | `fail` \| `manual_review` \| `never` — which verdict exits 1.                              |
| `--non-interactive`                       | off in a TTY | no   | Skip prompts. `--yes` and `-y` are aliases; `CI=true` has the same effect.                 |
| `--dry-run`                               | off      | no       | Write the prompt and plan, then stop before calling the agent.                             |

Reads: `<page>-qa-spec.json` and the spec documents in `<page>.qa-spec/`.

Writes: `<page>-hermes-judgment.json`, `<page>-hermes-judgment.md`,
`<page>-qa-judge-plan.md`, one `<page>-hermes-query-checkN.txt` and
`<page>-hermes-raw-output-checkN.txt` per judged test, the same two files named
`<page>-hermes-detect-…` for the session that read the account,
`<page>-qa-evidence-manifest.json`,
`<page>-qa-report.ctrf.json`, `<page>-qa-verdict-history.json`, an appended
`<page>-qa-runs.jsonl`, an `evidence/` directory, and a `videos/` directory when
`QA_RECORD_VIDEO` is set. Appends markdown to `$GITHUB_STEP_SUMMARY` when that
variable is set.

Exit codes: 0 when the verdict passes the `--fail-on` gate. 1 when it does not.
2 for usage errors, including an unknown `--fail-on` or `--state` value, and spec
documents that are missing or do not match the tests. 3 when the agent backend,
credentials, or staging origin are unusable, when the page cannot be read with the
QA account, and when the account is no longer in the expected state. 4 when the
agent returned unusable output. 129, 130, or 143 when SIGHUP, SIGINT, or SIGTERM
stopped the run; no verdict is written then.

How a verdict is reached, and which floors can downgrade it, is in
[How verdicts are decided](../explanation/how-verdicts-are-decided.md).

## review

Re-reviews the judgment with a second agent pass that does not browse: it reads
the plan, the judgment, the captured evidence, and the run ledger, and says which
passes and which not-applicable tests it doubts. Each of those becomes
`manual_review` in the judgment, and the run's verdict follows. So it does when the
review holds that a left-out test is for this account. A review never raises a
result.

When the captures do not fit into one prompt, the review takes several, each with
some of the checks.

| Option                 | Default | Required | Effect                                                                     |
| ---------------------- | ------- | -------- | ---------------------------------------------------------------------------- |
| `--page=<slug>`        | —       | yes      | Page id.                                                                   |
| `--target-path=<path>` | config  | no       | Staging path, used to label the review.                                    |
| `--samples=<n>`        | `1`     | no       | Integer 1–9. Runs the review `n` times. A criterion gets the majority's verdict, a doubt counts when at least half of the reviews have it, and one flagged review flags them all. |
| `--dry-run`            | off     | no       | Write the prompt and stop before calling the agent.                        |

Reads: `<page>-qa-judge-plan.md` (falling back to `<page>-qa-spec-live.md`),
`<page>-hermes-judgment.json`, the ARIA captures it names, and the run's entries in
`<page>-qa-runs.jsonl`.

Writes: `<page>-hermes-judge-review.json`, `<page>-hermes-judge-review.md`,
`<page>-hermes-judge-review-packet.md`, `<page>-hermes-judge-review-query.txt`, and
`<page>-hermes-judge-review-raw-output.txt` — one raw file per sample, suffixed
`-sample1`, `-sample2`, … when `--samples=` is above 1. From the second prompt on,
these three carry `-part2`, `-part3`, … as well. When it lowers a result it
also rewrites the judgment, the evidence manifest, the CTRF report, and the run's
entry in the verdict history. It appends `review-start` and `review` events to
`<page>-qa-runs.jsonl`.

Exit codes: 0 when the review approves the judgment, also with remarks (`concern`).
1 when it is `flagged`: an answer was taken back, or a criterion is `fail`. 2 when
`--samples=` is not an integer from 1 to 9, when the judgment artifact is missing, or
when the page was judged again in the meantime. 3 and 4 as for `judge`.

## slack

Posts the stored verdict to a Slack incoming webhook.

| Option                 | Default    | Required | Effect                                          |
| ---------------------- | ---------- | -------- | ------------------------------------------------- |
| `--page=<slug>`        | —          | yes      | Page id.                                        |
| `--notify=<mode>`      | `failures` | no       | `failures` \| `always` \| `never`.              |
| `--base-url=<url>`     | config     | no       | Origin used to build the link in the message.   |

`--notify=failures` posts on every status that is not `pass`, because a skipped
or unrecognised verdict means nothing was verified. Every message names the account
the verdict is about and the spec documents nobody judged on it.

Reads: `<page>-hermes-judgment.json`, `<page>-hermes-judge-review.json` when it
exists, `<page>-qa-ack.json`, and the `<page>-qa-run.invalid` quarantine marker.
Requires `SLACK_WEBHOOK_URL`.

Writes: appends a `slack` event to `<page>-qa-runs.jsonl`.

Exit codes: 0 after posting or after deliberately not posting. 2 when
`--page=` is missing, no target path resolves for the page, `--notify=` names
an unknown mode, or `<page>-hermes-judgment.json` does not exist. 3 when
`SLACK_WEBHOOK_URL` is unset, the webhook rejects the post, or the run is
quarantined.

## nightly

Runs `spec` → `abstract-ai` → `judge` → `review` → optional `slack` for one page
or many.

| Option                 | Default | Required        | Effect                                                                          |
| ---------------------- | ------- | --------------- | --------------------------------------------------------------------------------- |
| `--page=<slug>`        | —       | one of the three | Run this page.                                                                  |
| `--pages=<a,b>`        | —       | one of the three | Run these pages sequentially.                                                   |
| `--all`                | off     | one of the three | Run every page in the config's `pages` and legacy `targetPaths` blocks.        |
| `--target-path=<path>` | config  | no              | Single page only. Ignored for `--pages=` and `--all`, where config decides.     |
| `--with-slack`         | off     | no              | Run the `slack` stage on `fail` and `manual_review`.                            |
| `--with-issues`        | off     | no              | Run the `issues` stage after `review` for each page.                            |
| `--review-on=<mode>`   | `always` | no             | `always` \| `fail` \| `never` — when to run the review stage. `fail` reviews only verdicts that are not a pass, and then nobody doubts a pass. |
| `--skip-review`        | off     | no              | Alias of `--review-on=never`.                                                   |
| `--skip-abstract-ai`   | off     | no              | Never write spec documents, even when the page has none.                         |
| `--force-abstract`     | off     | no              | Update the page's spec documents before judging.                                 |
| `--force-judge`        | off     | no              | A new verdict, even when `versionUrl` reports the build of the last one.         |
| `--non-interactive`    | off in a TTY | no         | Forwarded to `judge`.                                                            |

A page that has spec documents is judged against them as they are: `nightly` does
not change documents people reviewed. When the tests changed since, `judge` stops
that page with exit 2 until somebody runs `spec-doc`. A page without documents gets
them, with a warning that nobody reviewed them.

When staging still runs the build of the last verdict, `judge` gets `--reuse-pass`:
it reads the account and keeps the pass if that verdict covers every test which fits
the account now. A kept pass is not reviewed again, unless its review never finished
or skipped an answer. When the review of a pass breaks, the `issues` stage still
files what the run found, but it closes nothing, because nobody doubted that pass
yet.

Every argv entry `nightly` does not consume itself is forwarded to the stage
scripts, so `--fail-on=`, `--samples=`, `--notify=`, and `--strict-config` reach
the stage that parses them.

Reads and writes: whatever its stages read and write.

Exit codes: the **worst** code any stage returned, ranked
0 < 1 < 2 < 4 < 3, with an unrecognised code ranked worse than all of them. A
verdict failure and an infrastructure failure never collapse into one code.

## doctor

Checks config, specs, agent backend, credentials, and stored artifacts before a
run costs agent time.

| Option            | Default             | Required | Effect                                             |
| ----------------- | ------------------- | -------- | ---------------------------------------------------- |
| `--page=<slug>`   | every configured page | no     | Check only this page.                              |
| `--json`          | off                 | no       | Machine-readable report on stdout.                 |
| `--check-network` | off                 | no       | Also fetch each target URL (HEAD/GET, 10s timeout).|

Reads: the project config, the spec directories, `~/.hermes/config.yaml` and
`~/.hermes/.env` for the Hermes provider check, and the stored artifacts.

Writes: nothing.

Exit codes: 0 when every required check passes. 3 otherwise. Config warnings
that other commands print above their output are captured into the table here.

## show

Prints the latest verdict, the account it is about, the per-check table, coverage,
and artifact paths for one page. It is the one command that names every test the
account left out, each with the reason.

| Option                  | Default | Required | Effect                                       |
| ----------------------- | ------- | -------- | ---------------------------------------------- |
| `--page=<slug>`         | —       | yes      | Page id.                                     |
| `--json`                | off     | no       | Machine-readable report on stdout.           |
| `--checks-only`         | off     | no       | Print only the per-check table.               |
| `--failed`              | off     | no       | Print only checks whose result is not `pass`. |
| `--evidence`            | off     | no       | Print artifact and evidence paths only.       |

Reads: the page's stored artifacts. A missing artifact is listed under
`Missing:` rather than failing the command.

Writes: nothing.

Exit codes: 0. 2 when `--page=` is missing.

## report

Renders one table over every configured page's latest judgment. Besides the verdict
it has a column for the account the verdict is about, and one for how many of the
page's spec documents it covers (`2/7`). `Checks (p/f/m)` counts the checks that
passed, failed, and need a person. `8/0/0 (2 not confirmed)` says that two of the eight
passes [stopped before the step that confirms](../explanation/how-verdicts-are-decided.md#what-earns-which-result).

| Option               | Default             | Required | Effect                                              |
| -------------------- | ------------------- | -------- | ----------------------------------------------------- |
| `--pages=<a,b>`      | every configured page | no     | Report only these pages.                            |
| `--format=<md｜json>` | `md`                | no       | Output format.                                      |
| `--out=<path>`       | —                   | no       | Also write the rendered report to this file.        |
| `--fail-on=<mode>`   | `fail`              | no       | `fail` \| `manual_review` \| `never`.               |

Reads: each page's stored judgment.

Writes: the rendered report to stdout, to `--out=` when given, and appended to
`$GITHUB_STEP_SUMMARY` when that variable is set.

Exit codes: 0 when no page fails the `--fail-on` gate. 1 when a page fails on
its verdict. 3 when a failing page is `quarantined` or `unreadable`, because
that is an infrastructure failure rather than a verdict. 2 when no pages resolve
or a value flag is invalid.

## issues

Files one GitHub issue per page whose verdict still needs someone to act, using
the `handoff` document as the body. It reuses an open issue rather than filing a
new one each night, and closes it when later runs settled every test it reports.

| Option              | Default      | Required | Effect                                                              |
| ------------------- | ------------ | -------- | --------------------------------------------------------------------- |
| `--page=<slug>`     | —            | no       | One page. Without it, `--pages=` or every configured page.          |
| `--pages=<a,b>`     | every configured page | no | File for these pages.                                          |
| `--issue-on=<mode>` | `unsettled`  | no       | `unsettled` (fail + manual_review) \| `fail`.                       |
| `--include-harness` | off          | no       | Also file `HARNESS_DEFECT` causes and quarantined runs.             |
| `--label=<name>`    | `qa:verdict` | no       | Extra label, repeatable. `qa:verdict` is always applied.            |
| `--allow-public`    | off          | no       | Permit filing on a public repository.                               |
| `--dry-run`         | off          | no       | Print the title and body that would be sent; make no API call.      |

Environment: `GITHUB_TOKEN` (the workflow needs `permissions: issues: write`)
and `GITHUB_REPOSITORY` as `owner/repo`. GitHub Actions supplies both.

Reads: `<page>-hermes-judgment.json`, `<page>-hermes-judge-review.json`,
`<page>-qa-runs.jsonl`, `<page>-qa-ack.json`, `<page>-qa-verdict-history.json`,
`<page>-qa-run.invalid`, and everything `handoff` reads to build the body.

Writes: an issue, a comment, or a state change on GitHub, and an `issue` event
appended to `<page>-qa-runs.jsonl`.

### What it decides

- **One issue per page**, found by the `<!-- playwright-spec-for-ai-agent:
  page=<slug> -->` marker in the body rather than by title, so renaming the
  issue does not orphan it.
- **Silence when nothing changed.** The body carries a fingerprint of the
  failing check set; an identical set produces no comment. A changed set
  comments and rewrites the body. A recurrence on a closed issue reopens that
  thread instead of filing a second one, so what was already tried stays
  attached.
- **A passing verdict closes it, once it settled every test the issue reports.**
  Only a real re-judgment against staging can produce that verdict, so a merged
  fix closes nothing by itself — the next run does.
- **A pass on another account closes nothing.** An issue about the Free plan stays
  open while the QA account is on Growth, because no run judged those tests. A
  changed body lists such tests under "Reported earlier, not settled by this run",
  and keeps what it said about each of them under `## Earlier report — <title>`.
  The issue closes when each of its tests passed, was acknowledged, or is gone from
  the specs.
- **The passes of a doubtful run settle nothing.** That is a run whose review never
  finished or does not stand behind it, one with a
  [violation](./artifacts.md#violation-kinds) that moves the verdict, and one whose
  verdict no check explains. It still files the checks that failed. Without such a
  check it neither files nor closes. A review that only took other answers back, or
  misses evidence or an answer for a test that did not pass, leaves the passes alone.
- **`HARNESS_DEFECT` is not filed by default**, nor is a quarantined run: a
  check that was never really judged is ops work, and filing it at the
  application team is how a label becomes noise. `--include-harness` opts in.
- **Acknowledged checks are excluded**, on the same rules as the Slack alert.
- **A flaky check adds `qa:flaky`** rather than being dropped, so the reader
  knows the finding may not reproduce.
- **A public repository is refused** without `--allow-public`, because the body
  carries the staging URL, the page structure, and evidence paths.

The footer that follows the handoff document — an `@mention` that triggers a
coding agent, for instance — comes from `github.issueFooter` in the project
config and nowhere else. Deciding who acts on a verdict is the operator's call.

Exit codes: 0, including when there is nothing to file. 2 for a bad flag value
or when no page resolves. 3 when `GITHUB_TOKEN`/`GITHUB_REPOSITORY` is missing,
when the repository is public without `--allow-public`, or when a GitHub API
call fails. One page's API failure does not stop the others.

## handoff

Renders the latest verdict as a fix-planning task for a coding agent: the account
it is about, and every unsettled check with the frozen Given/When/Then it was judged
against, the spec file and `@qa-live-policy` it came from, what the judge reported
observing, the reviewer's doubts, and how often the check has flipped across runs
that were asked the same.

| Option          | Default | Required | Effect                                                    |
| --------------- | ------- | -------- | --------------------------------------------------------- |
| `--page=<slug>` | —       | yes      | Page id.                                                  |
| `--all-checks`  | off     | no       | Include passing checks too, not only `fail`/`manual_review`. |
| `--out=<path>`  | —       | no       | Write to this file instead of stdout.                     |

Reads: `<page>-hermes-judgment.json`, falling back to
`<page>-qa-evidence-manifest.json` for per-check results when the judgment
recorded none; `<page>-qa-judge-plan.md` for each check's contract, falling back
to `<page>-qa-spec-live.md`;
`<page>-qa-spec.json` for the spec file behind it;
`<page>-hermes-judge-review.json`; `<page>-qa-verdict-history.json`.

Writes: the document to stdout, or to `--out=` when given. It writes nothing
else, and it neither edits a spec nor re-runs a stage — the output stops at a
plan, because a verdict that repairs itself is a verdict nobody can trust.

Everything the judge wrote is quoted, never inlined as instruction, and scanned
with the same injection patterns the runner applies to aria snapshots; a
suspicious line keeps its text and gains an `[!] injection-shaped` marker. A
heading holds only the title of a test that the plan or the specs have; what the
judge calls a check that nobody planned is quoted below it. This is the one
artifact whose reader holds write access to the repository, so it is built to be
read as evidence rather than obeyed.

Exit codes: 0, including when there is no judgment to hand off. 2 when `--page=`
is missing or `--out=` cannot be written.

## ack

Acknowledges one judged check so the Slack report stops re-alerting on it.

| Option                 | Default            | Required                | Effect                                        |
| ---------------------- | ------------------ | ----------------------- | ----------------------------------------------- |
| `--page=<slug>`        | —                  | yes                     | Page id.                                       |
| `--item=<check>`       | —                  | yes, to add an ack      | Exact check title from the latest judgment.    |
| `--reason=<text>`      | —                  | yes, with `--item=`     | Why it is acknowledged.                        |
| `--by=<name>`          | `$USER`, else `unknown` | no                 | Who acknowledged it.                           |
| `--until=<YYYY-MM-DD>` | 14 days from now   | no                      | Expiry.                                        |
| `--list`               | off                | no                      | Print the current acks for the page.           |
| `--remove=<check>`     | —                  | no                      | Remove one ack.                                |

Reads: `<page>-hermes-judgment.json`, to reject an `--item=` that no judged
check matches, and `<page>-qa-ack.json`.

Writes: `<page>-qa-ack.json`, and appends an `ack` event to
`<page>-qa-runs.jsonl`.

Exit codes: 0. 2 when `--page=`, `--item=`, or `--reason=` is missing, when
`--until=` cannot be parsed, or when `--item=` names no judged check.

## demo

Runs `spec` → `abstract-ai` → `judge` → `review` against the bundled demo app,
offline, with the `fixture` adapter. No credentials, no agent CLI, no network.

| Option        | Default          | Required | Effect                                            |
| ------------- | ---------------- | -------- | --------------------------------------------------- |
| `--out=<dir>` | a temp directory | no       | Write the throwaway project here. Implies `--keep`. |
| `--keep`      | off              | no       | Leave the output directory in place for inspection. |

`demo` is the one command that does not load your project config: it generates
a throwaway config and passes `--config=`, `--project-root=`,
`--auth-required=false`, and `--non-interactive` to each stage it spawns. The
[global options](#global-options) therefore do not apply to it.

Reads: the bundled demo spec and fixture responses.

Writes: the throwaway project with its spec documents and `__QA__` directory, removed on exit unless
`--keep` or `--out=` was passed.

Exit codes: 0 even when a stage exits non-zero — `demo` prints the stage's exit
code and continues, so a deliberately failing stage still demonstrates the whole
pipeline.

## benchmark

Asks an agent about recorded screens whose right answer is known, with the prompts
of a real run, and counts what it gets wrong. Without `--adapter=` no agent is
called: the command then only checks the harness, offline and for free.

| Option              | Default | Required | Effect                                                             |
| ------------------- | ------- | -------- | -------------------------------------------------------------------- |
| `--adapter=<name>`  | —       | no       | Ask this agent. It uses your login or key and may cost money.      |
| `--repeat=<n>`      | `1`     | no       | Integer 1–100. How often every case is asked.                      |
| `--output=<file>`   | —       | no       | Also write the report as JSON to this file.                        |

```bash
npx playwright-spec-for-ai-agent benchmark --adapter=claude --output=benchmark.json
```

Reads: the recorded screens of the package. No browser opens, and no project config
is needed.

Prints: the report as JSON on stdout. Then the score and every wrong answer by name
on stderr, for whoever runs it by hand.

Exit codes: 0 when every answer was right. 1 when an answer was wrong. 2 for a bad
flag value. 3 and 4 as for `judge`.

See [the benchmark guide](../how-to/benchmark.md) for the metrics and the recorded
scores.

## Global options

Every command except `demo` and `benchmark` accepts these.

| Option                    | Default                                    | Effect                                                                       |
| ------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------ |
| `--config=<path>`         | upward search from the project root        | Config file path; skips the search.                                          |
| `--project-root=<path>`   | the config file's directory, else cwd      | Project root. `--root=` is an accepted alias.                                |
| `--spec-dir=<template>`   | `src/page/{page}/__tests__`                | Spec directory template. `{page}` and `{root}` are substituted.               |
| `--output-dir=<template>` | `src/page/{page}/__QA__`                   | Output directory template. Same substitution.                                |
| `--strict-config`         | off                                        | Turn config warnings into a usage error. Same as `QA_STRICT_CONFIG=1`.        |
| `--env-file=<path>`       | `./.env.local` then `./.env`               | Load this env file **instead of** both defaults. A missing file exits 2.     |
| `--help`, `-h`            | —                                          | Print help. Placed after a command, prints that command's options.            |
| `--version`, `-V`         | —                                          | Print the package version.                                                   |

Key resolution for everything these flags touch is
**CLI flag > environment variable > config file > built-in default**. See
[Configuration](./configuration.md).

### Environment file load order

At startup the CLI loads `./.env.local`, then `./.env`. **Earlier wins**: a key
already present is never overwritten, and a real environment variable beats both
files, so an exported variable or a CI secret cannot be shadowed by a
checked-out file. Each file that is read prints
`[env] <path>: N applied, M already set in the environment (kept)`. A missing
file is skipped.

`QA_NO_ENV_FILE=1` disables env-file loading. Export it in the real
environment — setting it inside a file that is only read afterwards does
nothing. Node older than 20.12 cannot parse env files; the load is skipped with
a message.

### Exit codes

The exit codes are part of the CLI contract, so CI can branch on them.

| Code | Name          | Meaning                                                                   |
| ---- | ------------- | --------------------------------------------------------------------------- |
| 0    | ok            | Judged green, or nothing to judge.                                        |
| 1    | verdict fail  | The product under test was judged `fail` (or `manual_review` under `--fail-on=manual_review`), or the review does not stand behind the judgment, also when that was a `pass`. |
| 2    | usage         | Wrong flags, a missing `--page=`, or unusable config.                     |
| 3    | environment   | Agent CLI, model, credentials, or staging missing or unreachable.         |
| 4    | agent output  | The adapter ran but returned output the harness cannot use.               |

A verdict failure (1) and an infrastructure failure (3, 4) never share a code: a
nightly that cannot tell "staging is broken" from "staging is down" pages the
wrong person.

An unexpected error — a bug rather than an expected failure — exits 2 and keeps
its stack trace.

## Router and stage-script drift

The router in `bin/playwright-spec-for-ai-agent.mjs` prints the flag list, but
the stage script parses argv. Where the two disagree, the script wins. These
flags work today and are absent from `--help`:

| Flag                            | Accepted by                            | Note                                                                                        |
| ------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------- |
| `--dashboard-path=`             | `judge`, `login`                       | Default path used when building login context. The router rewrites the space form.          |
| `--root=`                       | every config-loading command           | Alias of `--project-root=`.                                                                 |
| `--target-path=`                | `slack`                                | `slack` resolves a target path and exits 2 when none resolves for the page.                 |
| `--strict-config`, `--spec-dir=`, `--output-dir=` | every config-loading command | Parsed by the shared config layer, so they work on commands whose `--help` omits them. |

Report any other divergence you find as a bug: the router's `VALUE_FLAGS` set is
what makes the space-separated form safe, and a value flag missing from it is
dropped rather than rejected.

## Related

- [Configuration](./configuration.md) — config keys, environment variables, discovery
- [Annotations](./annotations.md) — the `@qa-*` vocabulary `spec` parses
- [Artifacts](./artifacts.md) — the contents of every file these commands write
- [Adapters](./adapters.md) — which agent backend runs the AI stages
- [Run it in CI](../how-to/ci.md) — exit codes and flags in a workflow
- [Troubleshooting](../troubleshooting.md) — symptom-indexed fixes
