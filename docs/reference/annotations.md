# Annotation reference

The `@qa-*` comment vocabulary the `spec` command reads out of your Playwright
specs, with each annotation's scope, syntax, whether it is required, and its
effect. Written for someone annotating a spec file or debugging why `spec`
ignored one.

QA intent lives in the specs you already have, as `//` comments. `spec` parses
them. `spec-doc` also shows each live test's body to the agent that writes the
spec documents. `judge` reads those documents and never your test code, and no
command runs Playwright against staging.

## Parsing rules

Three rules account for most annotations that "did not work".

1. **An annotation must occupy a whole comment line.** Every pattern is anchored
   to the start of the line — leading spaces and tabs are allowed — and to the
   `//` that opens the comment. Prose that quotes an annotation is
   documentation, not an annotation.

   ```ts
   // @qa-live-skip: true                              ← activates
   // `@qa-live-skip: true` means the file is skipped  ← does not activate
   ```

2. **`@qa-live-skip` and `@qa-live-policy` differ on trailing text.**
   `@qa-live-skip` and `@qa-always-run` require the line to end after `true`, so
   `// @qa-live-skip: true // temporarily` does not activate.
   `@qa-live-policy` tolerates a trailing `// note` after the value.
   `@qa-fixture` tolerates neither: a trailing comment becomes part of the path.

3. **`@qa-live-policy` is mandatory on every parsed test.** Without one on the
   test or on an enclosing `test.describe`, `spec` exits 2.

## File-level annotations

Put these at the top of the spec file, before the imports.

| Annotation                | Syntax                    | Required | Effect                                                                    |
| ------------------------- | ------------------------- | -------- | --------------------------------------------------------------------------- |
| `// @qa-scenario: ACTIVE` | one whitespace-delimited token | yes  | Scenario id. A file without it is invisible to `spec`.                    |
| `// @qa-page: billing`    | one whitespace-delimited token | no   | Page id override, for a file that lives outside the page's spec dir.      |
| `// @qa-live-skip: true`  | exactly `true`, nothing after | no    | Exclude this file from live QA; every test in it becomes `skip`.          |
| `// @qa-always-run: true` | exactly `true`, nothing after | no    | Judge this scenario with every `judge --state=`, whichever state it names. |

`@qa-scenario` captures **one token** — `ACTIVE`, `CANCEL_PENDING`,
`billing-inactive`. Anything after the first token is ignored, so a prose
sentence becomes the scenario id `A`. The human-readable label comes from the
file's first `test.describe("…")` title instead, falling back to the file name.

The id does not decide which tests are judged. `judge` reads the account and picks
the tests that fit it from the spec documents
([the survey](../explanation/pipeline.md#the-survey)). It does so for
`@qa-always-run` scenarios too: one that is for another plan is left out. Only
`judge --state=<id>` selects by scenario id, and adds every `@qa-always-run`
scenario to the one you name. To have a test judged for every account, keep it in a
document that says `Read when: always`.

## Test-level annotations

| Annotation                                            | Scope                        | Required | Effect                                              |
| ----------------------------------------------------- | ---------------------------- | -------- | ----------------------------------------------------- |
| `// @qa-live-policy: readonly`                        | `test` or `test.describe`    | **yes**  | How far the judge may go on the live site.          |
| `// @qa-fixture: avatar=tests/fixtures/qa-avatar.png` | file, `test.describe`, or `test` | no   | Upload file for live file-input replay.             |

### `@qa-live-policy` resolution

A test-level annotation wins over the innermost enclosing `test.describe`, which
wins over an outer one. The parser walks up from the test through blank lines
and other `//` comment lines, and stops at the first line that is neither.

A test with no policy anywhere fails the whole `spec` run with:

```
Missing // @qa-live-policy on test "<title>" (<file>:<line>).
```

### `@qa-fixture` resolution

Paths are repo-relative and may be single- or double-quoted. Fixture names match
`[A-Za-z0-9_-]+`. Resolution is closest-wins **per fixture name**:

```
test comment > enclosing describe (innermost first) > file header
  > pages.{page}.fixtures > staging.fixtures > fixtures
```

Only `safe-interaction` tests attach files live. A fixture on any other test is
never offered to the judge, and one written directly on a
`safe-interaction-no-confirm` test makes `spec` warn — that check can never run.

`spec` warns `QA fixture missing on disk: <path>` for each missing file, then
fails with `N upload fixture(s) referenced by the QA spec do not exist:` and the
list. `--allow-missing-fixtures` downgrades that to the warnings alone.

The three config-level blocks are documented in
[Configuration](./configuration.md#staging-and-pagespage).

## Live-policy values

`@qa-live-policy` maps to a `liveRunPolicy` verb — what the judge is allowed to
execute — and a staging mode.

| Annotation                    | `liveRunPolicy`                   | Staging mode | Judge behaviour                                                                                  |
| ----------------------------- | --------------------------------- | ------------ | -------------------------------------------------------------------------------------------------- |
| `readonly`                    | `executable-readonly`             | read-only    | Inspect the page; no mutating clicks.                                                            |
| `safe-interaction`            | `executable-interaction`          | interaction  | Perform the `When` steps of the spec document once; dismiss risky dialogs with Esc. Mandatory to execute — not skippable for caution alone. |
| `safe-interaction-no-confirm` | `judgment-interaction-no-confirm` | interaction  | Open the flow, stop before the confirm or destructive submit, Esc out. A pass holds only up to that step, and reports write it as `pass (not confirmed)`. |
| `mock-judgment`               | `judgment-mock-api`               | read-only    | The CI test relied on `page.route` mocks that cannot be replayed. Look only, and judge the promise with the data the account has. |
| `subscription-mutation`       | `blocked-subscription-mutation`   | interaction  | Blocked on live: reported as `skip`.                                                             |
| `auth-mock`                   | `blocked-auth-mock`               | auth         | Blocked on live: reported as `skip`.                                                             |
| `skip`                        | `blocked-live-skip`               | live-skip    | Blocked on live: reported as `skip`.                                                              |

Every annotation maps to exactly one verb; there are no derived verbs, and
nothing about a test's body can change its policy. The tool does not interpret
your assertions at all: it reads annotations, and shows the Playwright source to the
agent that writes the spec documents. Any assertion Playwright can express is
therefore supported, including ones this tool has never heard of.

The harness treats `executable-interaction` and `judgment-interaction-no-confirm` as
**mutating**: when one of the judged tests has either, the run is not read-only, and
the guard that stops write requests is off for all of its tests. The session that
reads the account beforehand keeps the guard in any case. A rented browser
(`--browser-provider=browserbase`) never has it. See
[How verdicts are decided](../explanation/how-verdicts-are-decided.md).

### Project-specific policy names

The `livePolicies` config block adds annotation names, or redefines built-in
ones — it is consulted before the built-in table. Each entry must reuse one of
the seven verbs above.

```js
// playwright-spec-for-ai-agent.config.mjs
livePolicies: {
  "cancel-subscription": { liveRunPolicy: "blocked-subscription-mutation" },
  readonly: { liveRunPolicy: "judgment-mock-api" }, // redefines a built-in
},
```

```ts
// @qa-live-policy: cancel-subscription
test("cancels the plan", async ({ page }) => { /* ... */ });
```

`stagingMode` is optional and defaults to the mode of the built-in policy that
shares the same verb. Key details and validation messages are in
[Configuration](./configuration.md#livepolicies).

## Errors

| Message                                                                     | Exit | Cause                                                                    |
| --------------------------------------------------------------------------- | ---- | -------------------------------------------------------------------------- |
| `Missing // @qa-live-policy on test "<title>" (<file>:<line>).`             | 2    | No policy on the test or an enclosing `describe`.                        |
| `Unknown @qa-live-policy: <name>. Use one of: …`                            | 2    | Annotation name is neither built in nor configured. The message lists your configured custom names too. |
| `Configured @qa-live-policy "<name>" maps to unknown liveRunPolicy "<verb>".` | 2  | A `livePolicies` entry names a verb that is not one of the seven.        |
| `N upload fixture(s) referenced by the QA spec do not exist:`               | 2    | A `@qa-fixture` path does not resolve to a file. Use `--allow-missing-fixtures` to downgrade. |
| `[qa-spec] <file>: N test(s) could not be read and are missing from the QA spec.` | — | Warning, not an error. See [Unparsed tests](#unparsed-tests).       |
| `[qa-spec] <file>: "<title>" declares @qa-fixture but is safe-interaction-no-confirm …` | — | Warning. The judge never attaches files on that policy; use `safe-interaction` if selecting a file cannot submit it. |

## What `spec` discovers

`spec` reads every `*.spec.ts` in the resolved spec directory, keeps the files
that carry a `@qa-scenario` line, and drops the files that carry
`@qa-live-skip: true`.

It recognises `test`, `test.only`, `test.skip`, and `test.fixme` declarations,
with any quote style and any argument list. Only the declaration is read; the
body is passed through untouched.

### Unparsed tests

A test declaration that could not be located is counted, warned about, and
recorded in the artifact as `unparsedTestCount`. It is **absent** from the QA
spec rather than silently assumed to pass. Hooks such as `test.beforeEach` and
in-body modifiers such as `test.skip(condition)` are not counted.

## A complete file

```ts
// @qa-page: billing
// @qa-scenario: INACTIVE
// @qa-fixture: avatar=tests/fixtures/qa-avatar.png

import { expect, test } from "@playwright/test";

test.describe("Billing — inactive subscription", () => {
  // @qa-live-policy: readonly
  test("shows inactive billing state", async ({ page }) => {
    await page.goto("/settings/billing");
    await expect(page.getByText("Inactive subscription")).toBeVisible();
  });

  // @qa-live-policy: safe-interaction-no-confirm
  test("opens the cancellation dialog", async ({ page }) => {
    await page.getByRole("button", { name: "Cancel subscription" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
  });
});
```

`spec` reads this file as source material. It never runs Playwright against
staging.

## Limits and cautions

- Only `.spec.ts` files are read. Other extensions are ignored.
- A file-level `@qa-live-skip: true` overrides every test-level policy in that
  file: all of its tests become `blocked-live-skip`.
- If one comment block above a test contains two `@qa-live-policy` lines, the
  line furthest from the test wins. Write one.
- The spec hash covers **every** `.spec.ts` in the directory, not only the
  annotated ones — adding an annotation is itself a change. The spec documents are
  checked test by test instead: only the block of a changed test becomes outdated.

## Related

- [CLI reference](./cli.md#spec) — the `spec` command's flags and exit codes
- [Configuration](./configuration.md#livepolicies) — `livePolicies` and fixture defaults
- [Artifacts](./artifacts.md) — what `spec` writes
- [The pipeline](../explanation/pipeline.md) — where annotations enter the flow
- [Troubleshooting](../troubleshooting.md) — symptom-indexed fixes
