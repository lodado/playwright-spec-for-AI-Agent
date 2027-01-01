# Get started

This tutorial takes a developer who has Playwright specs and a staging deploy, and
ends with an AI-judged verdict on one live page. You will run the whole pipeline
twice: first offline against a bundled demo app, so you see the shape of a run
before configuring anything, then against a page of your own.

When you finish you will have:

- a `playwright-spec-for-ai-agent.config.mjs` pointing at your specs and your staging origin;
- one spec file carrying `@qa-scenario` and `@qa-live-policy` annotations;
- spec documents next to that file, saying in plain sentences what QA checks, and for which account;
- an output directory holding the judgment and the evidence for one page;
- a verdict on screen: `pass`, `fail`, `manual_review`, or `skip`.

## Prerequisites

- Node.js 20 or newer (`node --version`).
- A repository with Playwright specs in `*.spec.ts` files.
- A staging deploy of that app, reachable from your machine.
- For part 2 only: an agent backend. This tutorial uses Claude Code; you need the
  `claude` CLI, signed in, and `agent-browser` 0.44.0 or newer
  (`npm install -g agent-browser@latest`). On macOS, Codex works the
  same way with `QA_AI_ADAPTER=codex`. The default is `hermes-agent`; see
  [reference/adapters.md](./reference/adapters.md) for all of them.

Part 1 needs none of the above except Node.

## Part 1 — see a full run, offline

Run the demo. It serves a bundled demo app on a local port and drives the whole
pipeline with the `fixture` adapter, which returns canned output instead of calling
a model.

```bash
npx playwright-spec-for-ai-agent demo --keep
```

The command prints one section per stage. Abbreviated below, with `<out>` standing
in for the throwaway project directory named on the `Throwaway project:` line:

```text
Demo app served at http://127.0.0.1:64234 (spec: …/examples/demo-app)
Throwaway project: <out>
Adapter: fixture (offline; no model, no credentials, no network)

--- spec ---
Demo QA spec written: <out>/__QA__/demo-qa-spec.json
  Live QA tests in JSON: 3 included, 1 excluded (4 read total)
  - ACTIVE: 3 test(s), executable-interaction: 1, executable-readonly: 2

--- abstract-ai ---
Spec documents: <out>/e2e/demo.qa-spec
  active.md (3) — read when: always
Blocks: 3 written, 0 kept as edited, 0 removed, 3 total
Coverage: 3/3 requested blocks came back

--- judge ---
Preflight http://127.0.0.1:64234/dashboard -> HTTP 200
Check 1/3: shows the plan name in the header
Check 2/3: shows an account health score
Check 3/3: opens the plan details panel
Hermes demo QA judgment (browse): manual_review [HARNESS_DEFECT] — 3/3 planned
checks addressed (run run-ded21971)

--- review ---
Judge review: flagged
```

Three facts to take from this run:

- **The fourth test was excluded, and the run says so.** `demo.spec.ts` marks it
  `// @qa-live-policy: auth-mock`, which is blocked on a live site, so it becomes
  `skip` and appears in a "Skipped from live QA JSON" table instead of vanishing.
- **The offline verdict is `manual_review`, never `pass`.** The `fixture` adapter
  browsed nothing, so a green result would be a lie. An offline demo cannot look green.
- **`review` exits 1 here, and the demo explains why.** The fixture reviewer read
  nothing, so it flags the run. The `demo` command itself still exits 0.

Read the spec document the second stage wrote:

```bash
cat <out>/e2e/demo.qa-spec/active.md
```

The stage wrote one document per top-level `test.describe`, and this spec file has
one. Each annotated test became one Given/When/Then/Never block (comment lines are
left out here):

```markdown
Read when: always

### ACTIVE — shows an account health score

Policy: readonly · Source: demo.spec.ts

Given: the demo dashboard is open and the account health widget is present

When: the widget has finished loading and its value is read

Then: a numeric health score is shown together with its meter

Never: the score area stays empty, shows a spinner, or renders an error after load; mutations: 0
```

That document — not your test code — is what the judge is handed, one block at a
time: each test is judged in an AI session of its own. `Read when` says for which
account the document counts. A page with tests for several plans gets a document for
each, and the judge finds out which plan it is signed in as before it opens one.
Everything after this point is about producing such documents for your own page and
having an agent answer them against live staging.

## Part 2 — judge one of your own pages

Run every command below from your app repository, where the specs live.

### 1. Install the CLI

```bash
npm install -D playwright-spec-for-ai-agent
```

Install the optional peer too if you want the runner to own the browser, and with it
the trace, HAR, and screenshot evidence:

```bash
npm i -D @playwright/test && npx playwright install chromium
```

### 2. Write the config

Copy the shipped example and edit it:

```bash
cp node_modules/playwright-spec-for-ai-agent/playwright-spec-for-ai-agent.config.example.mjs \
   playwright-spec-for-ai-agent.config.mjs
```

Three blocks are enough to start. Point `specDir` at where your specs already are,
and name one page:

```js
import { defineConfig } from "playwright-spec-for-ai-agent/config";

export default defineConfig({
  paths: {
    specDir: "e2e/{page}",
    outputDir: "qa-output/{page}",
  },
  staging: {
    baseUrl: "https://staging.acme.dev",
    loginPath: "/login",
  },
  pages: {
    pricing: { targetPath: "/pricing", authRequired: false },
  },
});
```

Start with a page that needs no login (`authRequired: false`). It removes the
session step from your first run, and you can add an authenticated page once the
pipeline works. Every other key is in
[reference/configuration.md](./reference/configuration.md).

### 3. Annotate one spec file

Two annotations are mandatory: `@qa-scenario` at the top of the file, and
`@qa-live-policy` on every test (or on an enclosing `test.describe`).

```ts
// @qa-scenario: ACTIVE

import { expect, test } from "@playwright/test";

test.describe("Pricing page", () => {
  // @qa-live-policy: readonly
  test("shows the three plan tiers", async ({ page }) => {
    await expect(page.getByTestId("plan-tier")).toHaveCount(3);
  });
});
```

`readonly` tells the judge to inspect the page and click nothing that mutates state.
The other six policies — including the ones that block a test from live QA
entirely — are in [reference/annotations.md](./reference/annotations.md).

An annotation only counts when it is the entire comment line, so
`// @qa-live-skip: true // temporarily` does not activate. `@qa-live-policy` is the
one exception: a trailing `// note` after its value is tolerated.

### 4. Check the setup before spending a model call

Choose the agent for this shell, then check:

```bash
export QA_AI_ADAPTER=claude
npx playwright-spec-for-ai-agent doctor
```

`doctor` resolves the config, counts the annotated specs it found, checks the agent
backend and its model, and reports whether a session exists. It exits 0 when every
required check passes and 3 otherwise. Run against the config above, it prints:

```text
playwright-spec-for-ai-agent doctor

  PASS  config                     playwright-spec-for-ai-agent.config.mjs
  PASS  pricing · spec dir         e2e/pricing — 1 annotated, 0 @qa-live-skip, 1 runnable
  PASS  pricing · target           https://staging.acme.dev/pricing
  SKIP  pricing · last verdict     not judged yet
  SKIP  pricing · upload fixtures  No upload fixtures declared.
  PASS  adapter                    claude (auth=cdp-attach maxTurns=false video=true blocksEventLoop=false)
  PASS  adapter binary             /opt/homebrew/bin/claude
  PASS  agent-browser              /opt/homebrew/bin/agent-browser
  PASS  adapter login              claude is signed in
  PASS  adapter model              sonnet
  SKIP  session profile            none — judge would need credentials in the prompt
                                    → Run `npx playwright-spec-for-ai-agent login` to create one.
  SKIP  credentials                no configured page requires login
  PASS  @playwright/test           importable
  SKIP  SLACK_WEBHOOK_URL          unset — `slack` would refuse to post

0 failed, 0 warning, 9 passed, 5 skipped.
```

Fix every `FAIL` before continuing; each one prints a `→` hint naming the command
that resolves it. The `SKIP` rows above are expected on a first run against a page
with `authRequired: false` — nothing has been judged yet, no session is needed, and
Slack is not configured.

### 5. Write the spec documents

```bash
npx playwright-spec-for-ai-agent spec-doc --page=pricing
```

This reads your tests, and an agent drafts one Given/When/Then/Never block for each,
and the `Read when` line of each document:

```text
Pricing QA spec written: …/qa-output/pricing/pricing-qa-spec.json
  Live QA tests in JSON: 1 included, 0 excluded (1 read total)
  Excluded tests recorded in artifact: 0
  Spec sources hash: sha256:d8cec480f63a8e01713c3bc0798b6db4da71dcbfce3cdb20e3c3b5c0b530950b
  (run spec-doc --page=pricing to update the spec documents)
  - ACTIVE: 1 test(s), executable-readonly: 1
Spec documents: …/e2e/pricing/pricing.qa-spec
  any-account.md (1) — read when: always
Blocks: 1 written, 0 kept as edited, 0 removed, 1 total
Coverage: 1/1 requested blocks came back
Review the documents and commit them: `judge` judges against them.
```

An `excluded` count above zero is normal — it is your `blocked-*` policies doing
their job, and each excluded test is listed with its reason. A
`N test(s) could not be read` line means a test declaration could not be located
and was left out rather than assumed to pass; look at that test's shape before
trusting the coverage number.

To see the prompt and its size before spending a model call, pass `--dry-run`.

### 6. Review the documents and commit them

Open `e2e/pricing/pricing.qa-spec/any-account.md` (comment lines are left out here):

```markdown
# any-account

Read when: always

### ACTIVE — shows the three plan tiers

Policy: readonly · Source: pricing.spec.ts

Given: The Pricing page is freshly loaded.

When: Review the plan section in read-only mode, without selecting, purchasing or changing any plan.

Then: The page offers three distinct plan tiers, each identifiable as its own plan with readable, non-empty content; the run performs mutations: 0.

Never: Fewer or more than three plan tiers are shown, a tier is blank or broken, the plan section shows an error or stays empty after load, or the run writes any data.
```

This is the step that needs you. The agent wrote the block from the test's title,
with the code as a reference, and it can miss what you meant. Correct the sentences
where they are wrong, for example when a value from a mock ended up in them.

Read the `Read when` line with the same care. This page needs no login, so its
document counts for everybody. A document for one plan would say, for example,
`Read when: the account is on the Growth plan.` A line that is too narrow silences
its tests: the run still passes, and its report names the document among those
nobody judged.

Then commit the folder:

```bash
git add e2e/pricing/pricing.qa-spec && git commit -m "Add the pricing QA spec"
```

When a test changes later, run `spec-doc` again. It rewrites only the blocks of
changed tests, and it does not overwrite a block you edited without asking. It may
also write the `Read when` line above them again, unless you edited that line. Then
it prints the old one, so that you can compare the two.

### 7. Judge the live page

```bash
npx playwright-spec-for-ai-agent judge --page=pricing
```

For each block, a new agent session opens `https://staging.acme.dev/pricing` and
reports one check. The harness then scores those reports — it can lower the agent's
verdict but never raise it. One summary line comes back, in this shape:

```text
Hermes pricing QA judgment (browse): pass [NONE] — 1/1 planned checks addressed (run run-4f2a91c0)
```

`pass` is the harness's verdict after scoring, `NONE` is its cause, and `1/1` is the
coverage. A verdict of `manual_review` here is a result, not a failure — read
[explanation/how-verdicts-are-decided.md](./explanation/how-verdicts-are-decided.md)
for which floor produced it.

When some of your documents count only for certain accounts, one more session runs
first. It reads the account, and the run says what it found and which tests it
judges:

```text
Account: Plan: Growth, Subscription: active
Judging 3 of 12 tests, from growth
```

If your page needs a login, this is the step that fails without a session. Stop
here and set one up: [how-to/authentication.md](./how-to/authentication.md) covers
the three paths and which one your app forces on you.

### 8. Read the verdict

```bash
npx playwright-spec-for-ai-agent show --page=pricing
```

`show` prints the verdict and its cause, the run id and target, the account the
verdict is about, a per-check table with each check's cause and confidence, the
coverage count, the review result, and every artifact path. Here it is, abbreviated,
against the demo project from part 1, where the offline adapter judged nothing:

```text
Page QA — demo

  Verdict: MANUAL_REVIEW (HARNESS_DEFECT)
  Summary: shows the plan name in the header: Fixture adapter output — nothing was browsed or verified. Not a real verdict.
  Action:  shows the plan name in the header: Set QA_AI_ADAPTER to a real backend (claude, codex, hermes, aside, exec) before trusting a verdict.

  Run:       run-3d90c061  2027-01-01T09:40:13.259Z
  Agent:     fixture, 0s
  Target:    http://127.0.0.1:49888/dashboard
  Plan:      demo.qa-spec
  Spec hash: current (sha256:c80076f2…)

Account:
  Account:    not read, no test depends on it
  Judged:     active.md (3 of 3 tests)

Checks:
  RESULT         ITEM                               CAUSE           CONF  DETAIL
  -------------  ---------------------------------  --------------  ----  ------
  manual_review  shows the plan name in the header  HARNESS_DEFECT  low   Fixture adapter ran in browse mode…
  manual_review  shows an account health score      HARNESS_DEFECT  low   Fixture adapter ran in browse mode…
  manual_review  opens the plan details panel       HARNESS_DEFECT  low   Fixture adapter ran in browse mode…

Coverage:
  3/3 planned checks addressed.
```

Narrow the output when you only want part of it: `--failed` drops the passing
checks, `--evidence` prints artifact paths only, and `--json` emits the whole report
for a script.

## Verify you are done

You have a working setup when all four hold:

1. `doctor` exits 0.
2. `e2e/pricing/pricing.qa-spec/` is committed, and `qa-output/pricing/` contains `pricing-hermes-judgment.json`.
3. `show --page=pricing` prints a verdict and a per-check table with no missing rows.
4. `judge` exits 0 on a `pass`, and 1 on a `fail`.

Check the exit code directly:

```bash
npx playwright-spec-for-ai-agent judge --page=pricing; echo "exit=$?"
```

Exit 2 is a usage or stale-artifact problem, 3 is the environment, and 4 means the
adapter returned output the harness cannot use. The full table is in
[how-to/ci.md](./how-to/ci.md).

## Common stumbles

| Symptom                                                       | Cause                                                                    | Fix                                                                        |
| ------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| `spec` finds nothing                                          | No file in the resolved `specDir` carries a `@qa-scenario` line.         | Check the resolved path in `doctor`'s `spec dir` row, then add the annotation. |
| `Missing // @qa-live-policy on test "…"`                      | A parsed test has no policy, on itself or an enclosing `describe`.       | Add one. See [reference/annotations.md](./reference/annotations.md).       |
| `judge` says the spec documents do not match the tests        | A test was added, changed, or removed since the documents were written.   | Run `spec-doc`, review the change, then judge.                             |
| A test you expected is not in the results                     | The account is in another state than its document is for.                | `show` names every test that was left out, and why. Correct the `Read when` line, or sign in with the other account. |
| Every check comes back `manual_review`                        | The agent passed without citing evidence, or coverage was incomplete.    | Read [explanation/how-verdicts-are-decided.md](./explanation/how-verdicts-are-decided.md). |
| The verdict is a `pass` you do not believe                    | One run is a sample, not proof.                                          | Re-run, or use `review --samples=`.                                        |

Any error string not listed here is in
[troubleshooting.md](./troubleshooting.md), indexed by the message the CLI printed.

## Where to go next

- Add the second agent pass: `review --page=pricing` re-checks the judgment against a
  pinned evidence packet. A pass it doubts becomes `manual_review`, and the command
  exits 1.
- Chain the whole pipeline: `nightly --all --with-slack --non-interactive`.
- Put it in CI: [how-to/ci.md](./how-to/ci.md).
- Understand what each stage is for: [explanation/pipeline.md](./explanation/pipeline.md).
- Look up a term you hit along the way: [glossary.md](./glossary.md).
