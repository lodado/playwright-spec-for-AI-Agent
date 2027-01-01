# Changelog

> **About the 0.8.0 → 6.0.0 jump.** This file has no entries for 1.x through
> 5.x because none of those releases came from the history behind `main`. Their
> tags (`playwright-spec-for-ai-agent@1.0.0` … `@5.0.0`) still exist in the
> repository, but no commit they point at is reachable from `main`, so
> release-please had nothing to write. 6.0.0 was cut from `main` and, per its
> own entry below, restored the v0.8.0 runtime as the published package.
>
> Entries from 0.4.0 through 0.8.0 are commit subjects copied verbatim, and a
> few of them are Korean one-liners that say little. They are left as they are —
> rewriting released changelog entries breaks the links they carry. Going
> forward, commit subjects are written in English (see `CONTRIBUTING.md`),
> because release-please publishes each one unedited.

## [9.0.1](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v9.0.0...v9.0.1) (2027-01-01)


### Bug Fixes

* accept a quote whose spaces differ from the capture, and refuse one cut out of a longer number ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* find a tab that went to a plain http site in the recorded requests ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* keep a page's own statistics requests from handing a read-only run to a person ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* keep the login, tokens and passwords out of the HAR, the trace and the captures ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* refuse an agent-browser that reports a press as done that never reached the control ([#59](https://github.com/lodado/playwright-spec-for-AI-Agent/issues/59)) ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* say in every report that a pass is not confirmed, because nobody took the last step ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* say that a rented browser refused the login ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* send a test to a person when the thing it checks is missing and the page does not say why ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* show why Codex stopped, without the prompt it repeats ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* stop at once when only a person can remove the cause, such as a missing program ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))
* tell the agent how to measure a page, and never to repeat a press ([356ae71](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/356ae710b997969be754ca54fd1c36f538241e2b))

## [9.0.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v8.0.0...v9.0.0) (2027-01-01)


### ⚠ BREAKING CHANGES

* the spec document is a folder, `<page>.qa-spec/`, with one document per account situation. Run `spec-doc` and review what it writes. `judge` chooses the tests by what the account shows, `@qa-always-run` tests included; `--state=<id>` names them by hand. The judgment has `situation` instead of `accountState` and `notApplicable`. `expectedAccountState` is only checked when a survey reads the account, so not with `aside`, with `exec` in its default mode, or when every document says `always`.
* `nightly --review-on` defaults to `always`. A review that takes an answer back, or does not stand behind the run, turns a pass into `manual_review` and exits 1.
* the report of `benchmark` has other fields, and its scores cannot be compared with earlier ones.
* `judge` needs a spec document (`spec-doc --page=<page>`), and no longer falls back to a rule-based plan. `QA_JUDGE_MAX_TURNS` is now the budget of one session.

### Features

* doubt every pass in a second AI session before it counts ([963a69f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/963a69f1e583407a339811ec766d6b6944786456))
* examine a model with the prompts of a real run, on recorded screens ([963a69f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/963a69f1e583407a339811ec766d6b6944786456))
* find out which account is signed in, and judge the promise of each test that fits it ([#57](https://github.com/lodado/playwright-spec-for-AI-Agent/issues/57)) ([963a69f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/963a69f1e583407a339811ec766d6b6944786456))
* judge each test in its own AI session, with Claude or Codex, against a saved spec document ([#56](https://github.com/lodado/playwright-spec-for-AI-Agent/issues/56)) ([220aaca](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/220aaca24bdad7340c68773e5f912c353539c0a2))
* say in every report which account a verdict is about, and what nobody judged ([963a69f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/963a69f1e583407a339811ec766d6b6944786456))


### Bug Fixes

* clean up the stage, the browser and the raw trace after Ctrl+C or SIGTERM ([220aaca](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/220aaca24bdad7340c68773e5f912c353539c0a2))
* judge a build again when its last nightly run failed or reached no verdict ([220aaca](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/220aaca24bdad7340c68773e5f912c353539c0a2))
* keep a pass for one account from closing the issue of another ([963a69f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/963a69f1e583407a339811ec766d6b6944786456))
* keep login codes of an off-site redirect out of the judgment ([220aaca](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/220aaca24bdad7340c68773e5f912c353539c0a2))
* leave no tab that a test opened behind in an attached browser ([963a69f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/963a69f1e583407a339811ec766d6b6944786456))
* let a public page pass, and give state detection the runner's browser ([220aaca](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/220aaca24bdad7340c68773e5f912c353539c0a2))
* quote every name that the judge made up, in the handoff document and in issues ([963a69f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/963a69f1e583407a339811ec766d6b6944786456))
* refuse an attached browser that has tabs of other sites open ([220aaca](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/220aaca24bdad7340c68773e5f912c353539c0a2))

## [8.0.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.7.0...v8.0.0) (2026-10-08)

### ⚠ BREAKING CHANGES

* The package `exports` map is reduced to `./adapter`, `./config` and `./package.json`. The wildcard specifiers `./scripts/*` and `./*` are removed, so deep imports such as `playwright-spec-for-ai-agent/scripts/<file>.mjs` no longer resolve.
* Core modules take file and environment access as arguments instead of reading `node:fs` or the project config themselves: `hashFile(path, { readFile })`, `parseSpecFile(fileName, source, { livePolicyOverrides })`, `parseSpecDirectory(specDir, { io, livePolicyOverrides })`, and the run-ledger functions with `{ io }`.

### Fixes

* `nightly` exits with the larger of two different unrecognised stage exit codes, whatever order the stages exit in.

## [7.7.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.6.1...v7.7.0) (2026-09-28)

### Features

* Serve `qa_upload_fixture` to `cdp-attach` exec adapters as a shell command (`scripts/qa-upload-fixture.mjs`). The upload preflight probes the runner-owned bridge directly, without a model call.
* Carry each test's enclosing `test.describe` titles as `context` into the spec, the abstraction payload and the judge's check identities, so an `as is:` precondition reaches the plan's Given and the judge.
* `examples/exec-codex-agent-browser.sh` answers the text-only `abstract-ai` and `review` stages read-only, so one `QA_AGENT_CMD` covers `nightly`, and denies agent-browser `upload`, `download`, cookie, storage, session-state and routing actions.

### Fixes

* A check whose precondition is absent, or whose action was never performed, is reported `skip` with `ENVIRONMENT_DEFECT` instead of a `fail` with `PRODUCT_DEFECT`; the review's cause check says the same.
* Tell the abstraction agent that a `safe-interaction-no-confirm` test still runs and its Then is the state observable before confirm, never `skip` (prompt rev 4.2.0; cached plans regenerate).

## [7.6.1](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.6.0...v7.6.1) (2026-09-28)

### Security

* `examples/exec-codex-agent-browser.sh` no longer runs Codex with `--dangerously-bypass-approvals-and-sandbox`. A prompt injected through a staging page could have run any shell command on the operator's machine. Codex now runs in its `workspace-write` sandbox with writes confined to a per-run directory, and starts from an allowlisted environment so provider keys and other secrets never reach the agent's shell.

## [7.6.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.5.3...v7.6.0) (2026-09-28)

### Features

* Serve `qa_checkpoint` to exec adapters running under `QA_AGENT_AUTH=cdp-attach`. The prompt names a shell command (`scripts/qa-checkpoint.mjs`) that asks the runner to capture per-check evidence; the endpoint and token reach the CLI only through its environment. Exec passes are no longer demoted for lack of per-check evidence.
* Add `examples/exec-codex-agent-browser.sh`, a `QA_AGENT_CMD` wrapper in which Codex drives the runner's browser through the agent-browser CLI.

## [7.5.3](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.5.2...v7.5.3) (2026-09-24)

### Fixes

* `doctor` rejects the real `--credentials-in-prompt` flag under Browserbase instead of the misspelled `--creds-in-prompt`.
* Accept the documented `github.issueFooter` config key under `--strict-config`, and carry it from the config file to `issues` (it was silently dropped).
* Rewrite `--expected-account-state VALUE` and `--state VALUE` to their `=` form like every other value flag, instead of dropping them.
* Stop offering upload fixtures to checks that cannot attach them: only `safe-interaction` checks see fixtures in the judge plan and the abstraction prompt, `spec` warns about a fixture on a `safe-interaction-no-confirm` test, and a no-confirm check that needs a file is classified `SPEC_GAP`.
* Cite a checkpoint's ARIA snapshot along with its screenshot, and demote a pass whose cited snapshot contains none of its quoted observations.
* Quote Playwright test bodies up to 3,200 characters so conditional branches reach the judge, list uploads once in the judge prompt, and tell the judge each upload check needs its own upload and checkpoint.

### Refactoring

* Split the judge, project-config, `doctor`, and CLI entry flows into named steps with their decisions in module-private pure functions; the preflight plan is no longer written to disk.

## [7.5.2](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.5.1...v7.5.2) (2026-09-23)

### Fixes

* Send bounded, redacted ARIA snapshot contents to the text-only reviewer so it can inspect captured evidence.
* Attach readable, registered checkpoints to their own check when citations are missing. Unverified observations still require manual review.
* Keep approved interactions executable during plan abstraction, reject active tests rewritten as `Then: skip`, and regenerate plans cached under the older prompt.

## [7.5.1](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.5.0...v7.5.1) (2026-09-23)

### Fixes

* Let judge results omit check IDs when the exact test title is unique. The runner restores the internal ID before checking evidence and upload ownership.
* Keep duplicate-title checks, unknown IDs, duplicate reports, and foreign evidence from being accepted through title matching.
* Remove the requirement to copy a check ID into every result. Checkpoint and upload tools still use IDs to enforce per-check ownership.

## [7.5.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.4.0...v7.5.0) (2026-09-22)

### Features

* Add stable check IDs across plans, judgments, and review recommendations, with duplicate and missing-ID validation.
* Give Hermes native tools for runner-owned checkpoints and approved fixture uploads, with per-check upload receipts and byte verification.
* Add an offline verdict benchmark and an opt-in adapter benchmark over frozen evidence. CI retains accuracy and latency reports.

### Reliability

* Require runner-owned artifacts or observations verified in captured ARIA before accepting a pass. Reject evidence and upload receipts belonging to another check.
* Keep browser interception responsive during Hermes execution and isolate the QA plugin from other installed plugins.
* Preserve saved authentication when seeding browser sessions, and stop treating provider names as API-key requirements for Hermes OAuth.
* Remove the redundant model call from built-in Hermes upload preflight. Instruct live judges to respect source observation timeouts and verify request failures before blaming account credits.

### Documentation

* Explain check identity, evidence requirements, upload tools, benchmark scope, and adapter setup. Offline benchmark results do not establish live-browser accuracy.

## [7.4.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.3.0...v7.4.0) (2026-09-11)

### Features

* Add an optional Stagehand 3.7.3 AI adapter with local CDP attachment, structured QA output, explicit model selection, and text-only abstraction/review.
* Run asynchronous adapters without blocking runner-owned browser interception, while retaining the synchronous adapter API.

### Reliability

* Isolate Stagehand execution with bounded timeouts, output limits, secret redaction, and browser cleanup.
* Resolve HTTP CDP discovery endpoints before attaching Stagehand and preserve externally owned browsers on disconnect.
* Add offline Stagehand configuration checks and adapter lifecycle regression tests.

### Documentation

* Document installation, model billing, runtime requirements, and unverified remote-browser limitations. Stagehand remains opt-in; the default adapter is unchanged.

## [7.3.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.2.0...v7.3.0) (2026-09-08)

### Features

* Add an optional Browserbase browser provider, independent of the AI adapter. Local execution remains the default.
* Add Live View operator login, scoped persistent Context metadata, non-allocating doctor checks, and remote dashboard judgment with CDP evidence.
* Isolate remote synchronous agent execution in a child process to keep CDP responsive and support bounded process-group cancellation on macOS/Linux.

### Bug Fixes

* Verify delayed SPA authentication markers before spending an agent call, redact provider secrets from surfaced errors, and retain login locks through cleanup and Context persistence.

### Documentation

* Add English setup and verification recipes for Hermes, Aside, Claude Code, Codex, fixtures, and custom adapters.
* Document Browserbase login, evidence limits, remote safety boundaries, and platform-specific cleanup behavior. Browserbase does not enable local HAR/video or local origin/mutation enforcement.

### Release Automation

* Allow explicit manual release commits to publish npm without updating release PRs. GitHub Release announcements remain disabled.

## [7.2.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.1.1...v7.2.0) (2026-09-03)


### Features

* **adapter:** hand an exec agent the browser the harness already authenticated ([b00e11f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/b00e11f77c8f85748c914d767f2d165071f1c5b6))


### Bug Fixes

* **adapter:** read a fenced answer in an agent envelope as the verdict ([1febc7d](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/1febc7d94d1fa7640420cf8af4f2e7ee376c87a8))

## [7.1.1](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.1.0...v7.1.1) (2026-08-28)


### Bug Fixes

* catch a stale URL read, and a whole-page script failure, before they read as product defects ([e651b70](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/e651b7015c5654f5f2ec78a19f051be821b80968))
* **ci:** give the publish job permission to close out the release PR ([0496c42](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/0496c4280e4d328ef5c198800779bfc90dc4b746))

## [7.1.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v7.0.0...v7.1.0) (2026-08-28)


### Features

* add the handoff command ([c300c4f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/c300c4f3b5b8560884763ab06fe89bf2441caa15))
* file GitHub issues for verdicts that still need action ([ca08db1](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/ca08db117691fc1d690ff28981438ddcddbe6e62))


### Bug Fixes

* **ci:** close out the release PR the publish job tagged ([ffe89d6](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/ffe89d6747d3785a2e6b67c309c3697124fa9022))
* **handoff:** stop vouching for evidence the audited agent reported ([bfc3910](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/bfc39106f1d990a2830864fbc502592d8ef3851e))
* review failing verdicts, and resolve scenario-prefixed check names ([65fbeee](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/65fbeee36e02678cac2b03ec1f05354f3d0a29fc))

## [7.0.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v6.3.0...v7.0.0) (2026-08-28)


### ⚠ BREAKING CHANGES

* `{slug}-qa-spec-abstracted.json` is no longer written and `--strict-parser` is gone. Spec artifacts no longer carry `expectations`, `steps`, `parserCoverage`, `parserIntegrity`, or `unsupportedConstructs`. `parserVersion` is `2.0.0`, which invalidates cached plans built from 1.x artifacts. `scripts/dashboard-spec-parser.mjs` is now `scripts/spec-annotation-reader.mjs` and `parseDashboardSpecFile` is `parseSpecFile`.

### Features

* remove the Playwright assertion parser ([c41164d](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/c41164d1ffbe4574889d2b6835f8f1a06624bdc8))


### Bug Fixes

* **abstract-ai:** state the no-confirm rule and keep setup steps in When ([711674d](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/711674d3a620078d9b67861b70ffc33ae3c2849f))

## [6.3.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v6.2.0...v6.3.0) (2026-08-28)


### Features

* add strict parser integrity gate ([b03a21d](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/b03a21d63b6847ac3f2e231efa079e024e999358))
* cap parser gaps at manual review ([ae1f89d](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/ae1f89dc767da667803cfb11ab0786dee8f8938f))
* confirm the plan against the page, not against its own wording ([ccb616f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/ccb616f94b6bf58f54cda20fdba379ce7a470aa2))
* cross-check the live plan against what the parser read ([9ab3f33](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/9ab3f33c4ca49538298582a8c50f4ff6e0b1aad0))
* derive the live plan from playwright source, not parsed expectations ([d2ef52f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/d2ef52fc2c30ac5c78b7d2a2532170ae629d722a))
* extract ordered playwright action steps ([f4b4126](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/f4b4126a45760a7f57aed7053d57f6b3cf1bc6e8))
* parse common playwright locator assertions ([0f22372](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/0f223726571899b1577eece3c1e14555572c3cb1))
* prevent silent playwright assertion loss ([217470b](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/217470bfc9fa92722d763bf81cb64a25dc60a699))
* reuse a session instead of asking an agent to log in ([f23ca9f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/f23ca9fd528f7ae60c0ee47385f591a83fcdf56d))
* settle the account state before judging, then judge only that state ([e7631ee](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/e7631ee69a4b25103364eee853afad28833ebce4))
* show playwright source for every runnable check ([803ed10](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/803ed10948e6b1fc35bbe8ed1dd9790c65764031))
* verify verdicts in the harness instead of trusting agent prose ([947c436](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/947c4366b92077221cfbd2511fe4148673cbe103))


### Bug Fixes

* keep spec appendices when a live plan supplies the body ([e7e99a8](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/e7e99a847a3fe9ae63a341652ad4e02b222248bc))
* name the verdict for a mocked precondition the account cannot meet ([d13f17b](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/d13f17bc0e5ed0461b0e35dab421a4a5a30061fd))
* parse playwright test details objects ([d67eb83](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/d67eb83736482e5d8829da649822d8823fe424af))
* read assertions with options args and locators held in a local ([64fb2f2](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/64fb2f2536d6967f1b00557ca602dedadac77ccb))
* stop the cross-check from demanding literals the prompt generalizes ([2f00324](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/2f00324080cd3af1cd7e564fe3730e6301babb7a))

## [6.2.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v6.1.0...v6.2.0) (2026-08-27)


### Features

* add repository-pattern AI agent adapter (Hermes + Aside) ([f9b2f24](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/f9b2f24ecb7ea85ee0d74bc9d2b44c57aa76e143))
* pre-authenticated judge sessions, settle-aware judging, and failed-run quarantine ([b39a0e0](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/b39a0e0e3b399be556a1e9ae9bdf25e1d0300ac9))
* verdict floor, aside prelogin, runner contract suite, and judge hardening ([058e401](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/058e401c0ff084c6f1348673bcd3002f1347d55d))

## [6.1.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v6.0.0...v6.1.0) (2026-08-12)


### Features

* boot Hermes stateless per QA run ([f4c9694](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/f4c96940581e5e1ff812576a34b7675e55865e4c))

## [6.0.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v0.8.0...v6.0.0) (2026-08-12)


### Miscellaneous Chores

* restore v0.8.0 runtime as the published package ([15a21ef](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/15a21ef254e8e5da87dc1ac90986fb77b77ff614))

## [0.8.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v0.7.0...v0.8.0) (2026-06-21)


### Features

* login flag option 추가 ([c06ec8f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/c06ec8f9c79fbee308a87cfbfaad6742362f6ba5))

## [0.7.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v0.6.0...v0.7.0) (2026-06-09)


### Features

* enhance live QA test handling with new filtering and reporting functions ([1f226f5](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/1f226f5740d6b5216802658d75088d0bf545a289))

## [0.6.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v0.5.0...v0.6.0) (2026-06-09)


### Features

* abstract-qa 문구 수정 ([0ab43a7](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/0ab43a714a846f55d704cc212ff277bad2bd33c6))

## [0.5.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v0.4.2...v0.5.0) (2026-06-08)


### Features

* resolve judge target from config pageUrl with interactive override ([b1202c2](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/b1202c28b80c44999825dabd9e64027f04ae5ae5))

## [0.4.2](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v0.4.1...v0.4.2) (2026-06-06)


### Bug Fixes

* **ci:** ensure hermes-runner tests pass without local Hermes config ([82de29f](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/82de29f62e3796228b8b13cbd940435359f2f7da))

## [0.4.1](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v0.4.0...v0.4.1) (2026-06-06)


### Bug Fixes

* **ci:** ensure hermes-runner tests pass without local Hermes config ([4250348](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/42503480081d42640aba0ee3d0e2e04bff4b8423))

## [0.4.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v0.3.0...v0.4.0) (2026-06-06)


### Features

* add abstract option ([825336d](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/825336dfb32ae09213d230d0a7611f3eecfd038a))
* add review command and functionality for post-judge QA assessment ([1dab5e4](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/1dab5e4ef744a2fd990a0f551e1e287d1f338bbe))
* enhance QA tooling with new artifacts and updates ([fcc51a6](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/fcc51a650b905bfeea0083f873282989cd36cf2f))
* spec 옵션 추가 ([b1c082c](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/b1c082cd1dfd77a82ee2b0f69a0c0a9aeebcd91f))
* 프롬프트 정제 ([3b7ad27](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/3b7ad27cbed13036481a3e513e7a0ec2cff7b466))
* 피드백 반영 ([49f5136](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/49f51364868069b727e8005682aa73e41890ba27))


### Bug Fixes

* adjust argument handling for disabled_toolsets in buildHermesAgentArgs ([f316b6e](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/f316b6e98630bcfc5cf2540dc83d879871347b90))
* 에러 수정 ([e8c8d48](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/e8c8d486bc32c4f45a296d5823101b86697a7bcc))

## [0.3.0](https://github.com/lodado/playwright-spec-for-AI-Agent/compare/v0.2.0...v0.3.0) (2026-05-31)


### Features

* add example ([ae16491](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/ae16491e1b342d54007a2218ada138817a4bbd9b))
* add release-please configuration for automated releases ([87eafc6](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/87eafc6cf2ecc6caf61449b4223ceff1f6786d39))
* implement upload fixture support for live testing ([c18a586](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/c18a586ada893465f160743a246757ff882931c0))
* publish npx CLI and configurable project paths ([6c08d3b](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/6c08d3b4b9eaae1ae99156e84e60a9b517b066e4))
* rename package and update configuration for AI-assisted QA ([60ab7f7](https://github.com/lodado/playwright-spec-for-AI-Agent/commit/60ab7f7f60b7f6904eb06403b100c29ce0537013))
