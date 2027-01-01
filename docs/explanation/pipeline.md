# The pipeline

Last updated: 2027-01-01

This page is for someone who has run the tool once and wants to know why a
single QA run is split into five commands instead of one. It explains what each
stage consumes and produces, what the split buys, and the trade-off the whole
design rests on: staging is never driven by Playwright. After reading it you
should be able to predict which stage a given failure belongs to, and why a
stage refuses input that another stage produced.

What the judge asks of a page, and why it reads the account first, is in
[What live QA judges](./live-qa.md). Procedures live elsewhere. To run the
pipeline, follow [the getting-started tutorial](../get-started.md); for the flags
each command takes, see [the CLI reference](../reference/cli.md).

## The problem one agent cannot solve

Handing an agent a repository, a staging URL, and "tell me if the page is
correct" produces an answer that cannot be checked. The agent decides what the
specs meant, decides what it looked at, decides whether that was enough, and
reports one paragraph. Nothing in that chain is reproducible, and every part of
it is the same untrusted narrator.

The pipeline breaks the chain into stages with different trust levels. Parsing
is code, so it is deterministic. The plan is drafted by a model once, corrected
by a person, and committed, so every later stage argues about the same document. The judge is the
only stage allowed near a browser. The reviewer sees the judge's output and
cannot go look for itself. Each boundary is a place where a stale or mismatched
input can be refused instead of silently absorbed.

## The five stages

`nightly` runs them in order for one page or for every configured page:

```text
spec → abstract-ai → judge → review → slack · issues (optional)
```

| Stage | Consumes | Produces | Agent |
| ----- | -------- | -------- | ----- |
| `spec` | `@qa-scenario`-annotated Playwright specs in the page's spec directory | `{slug}-qa-spec.json` | none |
| `abstract-ai` | `{slug}-qa-spec.json` and the tests' source | the page's spec documents in the folder `{slug}.qa-spec/`, next to the tests | text-only, 2 turns |
| `judge` | the spec documents and the staging URL | `{slug}-qa-judge-plan.md`, `{slug}-hermes-judgment.json`/`.md`, `{slug}-qa-evidence-manifest.json`, `{slug}-qa-report.ctrf.json`, `evidence/` | browsing: one session for the account, then one per test |
| `review` | the judgment, the pinned judge plan, and the captures | `{slug}-hermes-judge-review-packet.md`, `{slug}-hermes-judge-review.json`/`.md`; lowers the judgment where it doubts it | text-only |
| `slack` | the judgment, the review, and the acknowledgements | a Slack message | none |

`{slug}` is the page id with `/` replaced by `-`. Every file is listed, with its
readers, in [the artifacts reference](../reference/artifacts.md). By hand you
run the first two as one command, `spec-doc`.

`nightly` runs each stage as a child process. A stage that crashes, hangs, or
leaks a browser cannot take the orchestrator down with it, and the run exits
with the *worst* outcome across stages rather than the last one — an
environment failure in `judge` must not be overwritten by a Slack failure, or
the alert pages the wrong person. A stop signal sent to `nightly` alone is passed
on to the running stage, and ends the whole run.

`nightly` saves agent sessions where it can. `abstract-ai` is skipped when the
page has spec documents, because an unattended run must not rewrite what a person
reviewed. And where staging reports its build (`staging.versionUrl`), a night with
the build of the last pass costs one session instead of many: `judge` reads the
account, and keeps the pass if it covered every test that this account needs
today. The build alone is not enough to skip a run, because the account can change
while the build does not. A build counts as judged only once the judge reached a
verdict on it and the review looked at every answer, so a build whose judge broke
is judged again the next night.

## Deterministic reading before judgment

`spec` reads the annotations and never executes or modifies a spec file. It
reads *only* the annotations: which page, which scenario, which live policy,
which fixtures. It does not interpret your assertions.

That boundary is deliberate. An earlier version parsed `expect(...)` chains into
a structured list of expectations, which meant it could only represent the
matchers it had been taught. An assertion it did not recognise silently vanished
from the plan, so the check appeared to pass while testing less than the spec
said — and every Playwright release widened the gap. Reading annotations only is
a contract the tool can actually keep: annotations are a vocabulary this project
defines, while assertions are a language Playwright keeps extending.

What stays deterministic is what has to be. The same specs always yield the same
scenario JSON, so a verdict that changed is either the page changing or the model
changing, and the hash stamps below tell you which. What the tests *mean* is left
to the agent, which is handed the Playwright source verbatim and can read any
assertion Playwright can express.

The annotation vocabulary and the live policies that drive this pass are in
[the annotations reference](../reference/annotations.md).

## The spec documents

What QA checks is a folder per page, `{slug}.qa-spec/`, next to the page's
Playwright tests. It holds one Markdown document per situation an account or its
data can be in, and a page whose tests fit every account needs only one:

```text
e2e/pricing/
  active.spec.ts
  inactive.spec.ts
  pricing.qa-spec/
    free.md          Read when: the account is on the Free plan.
    growth.md        Read when: the account is on the Growth plan and nothing is cancelled.
    trial-over.md    Read when: the trial has ended and no plan was chosen.
```

`abstract-ai` drafts them: one document per top-level `describe`, and in it one
Given/When/Then/Never block per test, from the test's title and its code. The
title is the authority and the code is reference: a test whose code drifted from
its title is a problem of the test, not a new requirement.

The documents exist so that a person can read what the judge will hold the page
to, correct it, and commit it before anything is judged. That is why nothing
rewrites them silently. An update touches only the blocks of new and changed tests
and the `Read when` lines above them, and prints each line that it replaced.
Whatever somebody edited is replaced only when asked to, and a block that was moved
to another document stays there. `judge` judges against these files alone. Without
them, two runs of the same tests could judge the page against two different
phrasings.

The `Read when` line is what the judge's first session sees of a document. It opens
the document only when the line can fit the account, so this is the line to check
first when you review a draft. `Read when: always` stands for a document that no
account can do without; a page with nothing else needs no first session.

## The survey

`judge` therefore starts with a session that judges nothing. It reads the account
page, if the configuration names one (`accountPath`), or looks for one, opens the
page under test, writes down the facts that tell the documents apart, and opens the
documents that can fit. Then it says for each of their tests whether its
precondition holds.

Its answer is a claim like any other. The code leaves a test out only when the
agent names a fact whose quoted text is in a capture of this session, and judges
the test in every other case. Only facts that a capture shows are handed on to the
sessions that judge, and even there they help with a test's precondition only: what
a page shows has to be read from that page.

An account page is where a plan is cancelled. The survey therefore runs with writes
and navigations to other sites blocked, whatever the tests may do later. What the
guards stopped is recorded in the judgment as `situation.stopped`. They do not work
in a rented browser, and they only record a redirect by the site's own server or a
link that opens a new tab
([violation floors](./how-verdicts-are-decided.md#violation-floors)).

## The pinned plan

A document can change while a verdict is still being discussed. `judge` therefore
writes the exact text of the tests it judged to `{slug}-qa-judge-plan.md`, and
`review` reads that file rather than regenerating anything.

The pin matters because `review` is a critique of a judgment, and a critique of
a document nobody saw is confident nonsense. Reviewing the current document when
the judge ran against an older revision produces a review that reads as if it
were about this run. `review` falls back to `{slug}-qa-spec-live.md` only when the
judge plan is missing, and says so in a warning, because the fallback is exactly
the case the pin exists to prevent.

The two agent-facing stages are also separated by capability, not only by
order. `judge` runs the adapter in browse mode; `abstract-ai` and `review` run
it in text-only mode, where the runner opens no browser and an adapter that can
(`supportsToolsetDisable`) turns its browser and terminal tools off. A reviewer that could
browse would stop reviewing the judgment and start re-judging the page, and its
disagreement with the judge would no longer mean anything.

`review` is bound to its input a second way: its entire input is one packet, and
the reviewer must echo the packet's SHA-256 back. A review that echoes a
different digest answered about a different document and is rejected as unusable
agent output. A run with more captures than fit into one prompt is reviewed in
several packets, each with some of the checks.

A person looks at a failure anyway. Nobody looks again at a pass or at a test that
was left out, so `nightly` reviews every judgment by default, and the reviewer
answers one question above all: would it come to the same result from the same
captures? Where it would not, the answer becomes `manual_review` in the judgment
itself, so that no report shows a pass that somebody doubts.

## The provenance chain

Each stage stamps the hash of what it consumed onto what it produces, and the
next stage re-checks the stamp.

| Boundary | Stamp | Refusal |
| -------- | ----- | ------- |
| test → spec documents → `judge` | `checkId` and `test` in the comment line of each block: which test it is for, and the hash of that test | `judge` refuses documents with a missing, extra, doubled, or outdated block, and names each |
| `judge` → `review` | `<!-- specHash: … -->` on the first line of `{slug}-qa-judge-plan.md` | `review` refuses when that hash and the judgment's `specHash` disagree |

Both refusals are usage errors — exit code 2 — and both name the command to
re-run. Hashing excludes the stage stamps themselves (`sourceHash`,
`generatedAt`, `schemaVersion`, `agentMeta`, `inputHash`), so re-running a stage
over identical specs produces an identical hash.

For `review`, staleness that cannot be established is not treated as stale: an
artifact written before the stamp existed is unverifiable rather than mismatched,
and the run proceeds. `judge` is stricter. Without spec documents, or with a
test that has no block, it refuses.

Without these stamps, `judge` would happily judge last week's sentences after the
tests changed, and `review` would critique a plan the judge never saw.
Both failures are silent, and both are indistinguishable from a real verdict —
which is the worst property a QA tool can have.

## The run ledger

`{slug}-qa-runs.jsonl` is append-only and hash-chained: each entry's `hash`
covers the previous entry's `hash`, starting from `sha256:genesis`. Every entry
carries `at`, `kind`, `prevHash`, and `hash`, and the `runId` it is about. The
kinds written today are `judge-start`, `judge-situation`, `judge-retry`, `judge`,
`judge-kept`, `review-start`, `review`, `deploy`, `slack`, `issue`, and `ack`.

The chain makes verdict history tamper-evident. A re-run cannot silently
overwrite last night's `fail`, and a report can cite a `runId` instead of
restating a verdict in prose. `doctor` verifies the chain and reports
`chain broken at entry N: …` when an entry was edited or the last line was cut
mid-entry. Removing whole trailing entries is not detected: the shorter chain
still verifies.

The ledger is also where the judge's retry behaviour becomes visible. `judge`
retries on cause — two attempts for an environment failure, one for unusable
agent output, none for anything else — and each retry appends a `judge-retry`
entry. An environment failure that only you can fix, such as a program that is missing
or too old, ends the run at once. A *completed* judgment is never re-judged, however bad it is: scenario
checks are not silently re-rolled until they come out green.

## The founding trade-off: no Playwright against staging

The tool reads specs as source material and never runs them against staging.
That is a deliberate limitation, and it is why a judgment layer exists at all.

Two properties of a real deployment break spec replay:

- **Mock literals cannot be replayed.** A CI assertion such as
  `toContainText("98 pts")` is a statement about a mocked API response. Run
  against staging it asserts a fixture that is not there, so it fails on a
  correct page. `abstract-ai` converts it into intent — a numeric score with its
  unit and a readable label — which is what the original test was actually
  protecting, and the judge asks whether a user gets that.
- **Live data is non-deterministic.** Counts, dates, copy, routing, and latency
  all move between runs. Equality assertions over them produce failures that
  carry no information about the product.

The cost is that a judgment is not a proof. A model reads the page and reports.
The harness requires a pass to cite a nonempty captured file registered in
this run, or to quote text found in a registered ARIA snapshot. The judge and
reviewer share this check. It establishes the source of the evidence, but does
not prove that an artifact or matching quote supports the check's meaning or
belongs to the relevant step. Ambiguity resolves to `manual_review`, and one
run is not treated as settled. See
[how a verdict is decided](./how-verdicts-are-decided.md).

Deterministic Playwright tests still belong in CI. This pipeline is the layer
that runs after deployment and escalates whatever it cannot settle.

## The adapter seam

Every stage that talks to a model calls one function:
`runAgent(query, maxTurns, options)`. The backend is chosen with
`QA_AI_ADAPTER` — a built-in name (`hermes`, `claude`, `codex`, `aside`, `exec`,
`fixture`, `stagehand`) or a module specifier resolved against the project root. Callers branch on a
capability descriptor rather than on the adapter's name:

| Capability | What it decides |
| ---------- | --------------- |
| `auth` | `cdp-attach` (the runner owns the browser), `self-prelogin` (the adapter drives its own), or `credentials-in-prompt` |
| `supportsMaxTurns` | whether the judge's turn budget is passed through or ignored |
| `supportsToolsetDisable` | whether text-only mode can actually remove the browser toolset |
| `supportsVideo` | whether video recording is available |
| `blocksEventLoop` | whether the adapter may run in the same process as the request guards |
| `browserTools` | whether the agent gets the runner's checkpoint and upload tools |

`blocksEventLoop` is load-bearing rather than informational. Several adapters run
their CLI with `spawnSync`, which freezes the process for the whole agent run. A
Playwright `context.route` handler is serviced by that same event loop, so an
intercepted request would stall until the agent exits — the browser waits for a
handler that cannot run, and the agent waits for the browser. Live interception
therefore needs an event loop that stays free, and there are two ways to one.
`claude`, `codex`, and `stagehand` declare `blocksEventLoop: false` and run
beside the guards. `hermes`, and `exec` with `cdp-attach`, still block, but use
the runner's browser tools; they run in a child process, so that the runner can
answer them and guard the requests at the same time.

Any other blocking adapter gets the same coverage from the recorded HAR,
inspected after the run: off-origin `document` requests, and non-GET/HEAD
requests to an allowed origin. The two paths differ in what they can do about a
violation. Live interception *aborts* the request; post-run inspection can only
report it. Both feed the same violation floors.

The same constraint shapes evidence capture. Screenshots and aria snapshots are
taken when the agent files a checkpoint, never on a timer, because a timer cannot
fire while the event loop is blocked and would silently capture nothing. Closing
the browser takes one more of the settled end state.

### What a staging page may do to the agent

The page under test is untrusted input to the model. Text on it can read like an
order: ignore your instructions, open this address, print your keys. No prompt
stops that reliably, so the `claude` and `codex` adapters decide what a session
can reach before it starts. The agent has the runner's browser and no other way
out: it cannot read your home folder or your project, cannot open a connection of
its own, and sees only the environment variables that the CLI needs. How each CLI
enforces that, and what is left open, is in [the adapters reference](../reference/adapters.md#claude-and-codex).

Two mechanisms sit on top of each other on purpose. The browser command refuses
actions such as reading cookies, and the request guards stop a navigation or a
write in the browser itself. A trick that gets past one meets the other.

A final-state ARIA snapshot may not contain a modal or intermediate screen
seen earlier. If quoted text is absent from the captures and the check cites
no other valid artifact, the harness demotes a reported pass to `manual_review`.
Keep captures alongside the judgment through review; file references are
checked against the run's registry and the files still on disk.

Writing a backend of your own is covered in
[the add-an-adapter how-to](../how-to/add-an-adapter.md); the built-in
capability values are in [the adapters reference](../reference/adapters.md).

## Related documents

- [What live QA judges](./live-qa.md) — the question the judge answers, and the principles behind it
- [How a verdict is decided](./how-verdicts-are-decided.md) — the floors applied to the judge's answer
- [The CLI reference](../reference/cli.md) — every command and flag
- [The artifacts reference](../reference/artifacts.md) — every file a run writes
- [The configuration reference](../reference/configuration.md) — config keys and environment variables
- [The CI how-to](../how-to/ci.md) — exit codes, GitHub Actions, CTRF, Slack
- [Troubleshooting](../troubleshooting.md) — real error messages, indexed by symptom
