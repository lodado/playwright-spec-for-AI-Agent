# Adapters reference

Look up which agent backend a run uses, which environment variables configure
it, and what its capability descriptor declares. This page is for an operator
choosing or debugging a backend. For setup and execution, see
[Run an adapter](../how-to/run-an-adapter.md); to write your own, see
[Add an adapter](../how-to/add-an-adapter.md).

Every stage that calls a model — `abstract-ai`, `judge`, `review` — goes through
one function:

```
run(query, maxTurns, options) -> parsed JSON
```

`QA_AI_ADAPTER` selects the backend. The default is `hermes`.

Browserbase is a **browser provider**, not an AI adapter. The browser provider
defaults to `local`. Browserbase judge accepts only `cdp-attach` adapters and
rejects `--credentials-in-prompt`. See [Run QA in Browserbase](../how-to/browserbase.md).

```bash
QA_AI_ADAPTER=aside npx playwright-spec-for-ai-agent judge --page=dashboard
```

The value is either a built-in name (`hermes`, `claude`, `codex`, `aside`,
`exec`, `fixture`, `stagehand`) or a module specifier — anything starting with `@` or containing `/` or `.`, resolved
from the directory the command ran in.

Whichever backend ran is stamped onto the result as
`agentMeta: { adapter, model, durationMs }`, and `source` is set to the adapter
name (`hermes-agent` for `hermes`). Both come from the adapter, not from the
agent's self-reported `source`, which comes from a prompt template and is wrong
whenever the backend is swapped.

## Built-in adapters

| Name      | Runs                              | `auth`                              | `supportsMaxTurns` | `supportsToolsetDisable` | `supportsVideo` | `blocksEventLoop` | `browserTools` |
| --------- | --------------------------------- | ----------------------------------- | ------------------ | ------------------------ | --------------- | ----------------- | -------------- |
| `hermes`  | the `hermes-agent` CLI            | `cdp-attach`                        | `true`             | `true`                   | `true`          | `true`            | `true`         |
| `claude`  | Claude Code (`claude -p`)         | `cdp-attach`                        | `false`            | `true`                   | `true`          | `false`           | `true`         |
| `codex`   | Codex (`codex exec`)              | `cdp-attach`                        | `false`            | `false`                  | `true`          | `false`           | `true`         |
| `aside`   | `aside exec`                      | `self-prelogin`                     | `false`            | `false`                  | `false`         | `true`            | `false`        |
| `exec`    | the CLI named by `QA_AGENT_CMD`   | `credentials-in-prompt`<sup>1</sup> | `false`            | `false`                  | `false`<sup>1</sup> | `true`        | `false`<sup>1</sup> |
| `fixture` | nothing — canned JSON, no network | `credentials-in-prompt`             | `false`            | `false`                  | `false`         | `true`            | `false`        |
| `stagehand` | optional Stagehand SDK worker | `cdp-attach` | `true` | `true` | `true` | `false` | `false` |

Stagehand is opt-in: see [Run QA with Stagehand](../how-to/stagehand.md).
It requires the optional `@browserbasehq/stagehand@3.7.3` package and an explicit
`QA_STAGEHAND_MODEL`. Local browser execution has no Browserbase hosting charge;
model API usage is billed separately. It uses an async worker; the pipeline calls
`runAgentAsync()` and keeps existing synchronous adapters compatible.

<sup>1</sup> `QA_AGENT_AUTH=cdp-attach` sets `auth`, `supportsVideo`, and
`browserTools` on the `exec` adapter. Set it only when the CLI's browser tools
honour `BROWSER_CDP_URL`.

Hermes, Aside, and exec spawn their CLI with `spawnSync`. Fixture returns JSON
in-process and spawns no CLI. All four inherit `blocksEventLoop: true` as a
conservative descriptor default. Claude, Codex, and Stagehand leave the runner's
event loop free.

### `hermes`

Runs the `hermes-agent` CLI, resolved in this order:

1. `~/.hermes/hermes-agent/venv/bin/python ~/.hermes/hermes-agent/run_agent.py`, when both exist;
2. `~/.hermes/hermes-agent/venv/bin/hermes-agent`, when it exists;
3. `hermes-agent` on `PATH`.

| Variable                       | Default                                                      | Effect                                                                   |
| ------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `HERMES_INFERENCE_MODEL`       | `model.default` (then `model.model`) in `~/.hermes/config.yaml` | The model passed as `--model`. No model anywhere is an environment error. |
| `HERMES_INFERENCE_BASE_URL`    | `base_url` in `~/.hermes/config.yaml`                        | Passed as `--base_url` for a self-hosted or proxy endpoint.               |
| `HERMES_QA_TIMEOUT_MS`         | `600000`                                                     | Wall-clock bound on the spawned process.                                  |
| `HERMES_QA_DISABLED_TOOLSETS`  | `browser,web,terminal`                                       | Additional disables in text-only mode; browser/web/terminal cannot be enabled.       |
| `HERMES_QA_COMMAND`            | `hermes-agent`                                               | Reserved. Any other value aborts the run with a usage error.              |

Every run boots stateless. The adapter creates a throwaway `HERMES_HOME` under
the system temp directory, copies only `auth.json`, `config.yaml`, `.env`, and
`SOUL.md` from the real `~/.hermes`, and deletes it when the process exits. The
`memory` toolset is disabled on every run, in both modes, so nothing learned in
one QA run reaches the next.

### `claude` and `codex`

Run a CLI you are already signed in to: Claude Code (`claude -p`) or Codex
(`codex exec`). Setup is in
[Run an adapter](../how-to/run-an-adapter.md#claude-and-codex).

| Variable              | Default                      | Effect                                                             |
| --------------------- | ---------------------------- | ------------------------------------------------------------------ |
| `QA_CLAUDE_MODEL`     | `sonnet`                     | Passed as `--model`.                                               |
| `QA_CODEX_MODEL`      | Codex's own default          | Passed as `-m`.                                                    |
| `QA_AGENT_TIMEOUT_MS` | `600000`                     | Wall-clock bound on one AI session.                                |

Both need `agent-browser` 0.44.0 or newer on `PATH` for the `judge` stage. An older
one can report a press as done that never reached the control, so the run refuses it.
The agent works only in the runner's browser, so `--credentials-in-prompt` is refused,
and a page that needs a login needs the `login` command first.

A staging page can contain text that tries to give the agent orders. What a
session can reach is therefore fixed before it starts:

| Limit         | `claude`                                                              | `codex`                                                                                     |
| ------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Commands      | Four scripts of this package: `qa-browser.mjs`, `qa-checkpoint.mjs`, `qa-upload-fixture.mjs`, and `qa-read-document.mjs`. Everything else is refused. | Any command, inside Codex's sandbox. |
| Files         | None: no file tool is on.                                             | Reads the system files, `node`, `agent-browser`, and this package's `scripts/`. The home folder and the project stay closed. Writes only to a throwaway folder. |
| Network       | Only through the browser command.                                     | None. Only the runner's own socket folder is open.                                          |
| Browser       | Looking, moving, and acting on the page, also in another window size or in dark mode. Reading cookies, storage, or requests, running scripts in the page, and leaving the site under test are denied. | The same. |
| Your settings | Not loaded: no personal or project settings, plugins, hooks, or MCP servers. | Not loaded (`--ignore-user-config`).                                                  |
| Environment   | An allow-list. The other variables of your shell are not passed on, and a command that would put a variable or your home folder's path into the page is refused. | The same allow-list. Codex's shell can read what is on it. |

`abstract-ai` and `review` get no browser. Claude gets no tools at all there,
and Codex gets a sandbox that reads only the system files.

Codex ignores a setting it does not know, and its network limit needs a feature
that Codex marks as experimental. The runner therefore tries the sandbox before
each browser session, without a model call, and refuses to run (exit 3) when it
does not hold. `doctor` makes the same check:

| Message starts with                                         | Meaning                                                        |
| ----------------------------------------------------------- | -------------------------------------------------------------- |
| `node or agent-browser cannot start in Codex's sandbox`     | They are installed in a folder that the sandbox keeps closed.  |
| `commands codex runs can read your home folder`             | This Codex has no permission profiles.                         |
| `commands codex runs can reach the network`                 | This Codex has no network proxy.                               |
| `commands codex runs cannot reach the runner's browser`     | This is Linux: see the limits below.                           |
| `Codex's sandbox could not be checked`                      | This Codex has no `codex sandbox`.                             |

Known limits:

- `codex` judges on macOS only. According to its documentation, Codex's Linux
  sandbox closes the Unix sockets that the browser command needs, so a Linux
  machine, most CI runners included, gets a refusal. Use `claude` there.
  `spec-doc` and `review` need no browser and are not affected.
- Checked on macOS with Claude Code and Codex 0.180. Linux, Windows, and
  Browserbase are not verified.
- The temporary folder's path must be short, because macOS limits a socket's
  path to about 100 characters. The run says so and asks for another `TMPDIR`.
- A run that is killed with SIGKILL cannot clean up. Its browser helper ends by
  itself once it was idle for `QA_AGENT_TIMEOUT_MS`.

### `aside`

Runs `aside exec` and needs the `aside` CLI on `PATH`. The `maxTurns` argument
is ignored: Aside has no turn flag, so the wall-clock timeout is the only bound.

| Variable               | Default                | Effect                                                       |
| ---------------------- | ---------------------- | ------------------------------------------------------------ |
| `ASIDE_QA_MODEL`       | Aside's user settings  | Passed as `-m`. Also recorded as `agentMeta.model`.           |
| `ASIDE_QA_EFFORT`      | Aside's user settings  | Passed as `--effort`.                                        |
| `ASIDE_QA_TIMEOUT_MS`  | `600000`               | Wall-clock bound on the spawned process.                     |
| `ASIDE_QA_COMMAND`     | `aside`                | Reserved. Any other value aborts the run with a usage error.  |

Aside drives its own persistent browser, so `judge` authenticates that browser
before the run. A configured `staging.storageState` (or
`pages.{page}.storageState`) wins: its cookies and `localStorage` are seeded
into Aside's browser and `prelogin` is never called. Without one, `prelogin`
pipes a login script to `aside repl` on stdin, keeping credentials out of the
prompt, out of argv, and out of session logs. Seeding goes through
`document.cookie`, which cannot set an httpOnly cookie — see
[httpOnly session cookies cannot be seeded](../troubleshooting.md#httponly-session-cookies-cannot-be-seeded).

### `exec`

Runs whichever agent CLI a team already has. The stage prompt goes on **stdin**,
never argv, because argv is world-readable in `ps` and a credentials-in-prompt
prompt carries secrets.

```bash
QA_AI_ADAPTER=exec QA_AGENT_CMD="claude -p --output-format json" \
  npx playwright-spec-for-ai-agent judge --page=pricing
```

| Variable                | Default                  | Effect                                                                                  |
| ----------------------- | ------------------------ | ---------------------------------------------------------------------------------------- |
| `QA_AGENT_CMD`          | none — required          | Executable and arguments, split by a limited quote-aware tokenizer. Not a shell command. |
| `QA_AGENT_AUTH`         | unset                    | `cdp-attach` sets `auth: "cdp-attach"` and `supportsVideo: true`; any other value is ignored. |
| `QA_AGENT_TIMEOUT_MS`   | `600000`                 | Wall-clock bound on the spawned process.                                                  |

`QA_AGENT_CMD` is also recorded as `agentMeta.model`. A missing `QA_AGENT_CMD`
is an environment error carrying the fix.

The child uses `shell: false`. Pipes, redirects, variable expansion, and shell
escape rules are not evaluated. Whole arguments can be single- or double-quoted,
but this is not a full shell parser. Put structured MCP arrays in a config file
rather than nesting CLI, shell, and TOML quoting.

#### Handing the CLI our browser

Under `QA_AGENT_AUTH=cdp-attach` the runner owns the browser and knows its CDP
endpoint only at run time, so a static MCP config file can never name it. The
adapter therefore copies `BROWSER_CDP_URL` into the child environment under the
names browser MCP servers read:

| Forwarded as                   | Read by                    |
| ------------------------------ | -------------------------- |
| `PLAYWRIGHT_MCP_CDP_ENDPOINT`  | `@playwright/mcp`          |

With the local provider, a value already present in the environment is not
overwritten. A stale value can therefore send the agent to the wrong browser.
Nothing is forwarded when
`QA_AGENT_AUTH` is anything but `cdp-attach`, or when no runner browser is open.

With Browserbase, the isolated agent worker overrides both `BROWSER_CDP_URL`
and `PLAYWRIGHT_MCP_CDP_ENDPOINT` with the allocated session endpoint. The parent
environment is unchanged. Do not override the endpoint in MCP configuration.

Example commands, after completing the MCP and session setup in
[Run an adapter](../how-to/run-an-adapter.md#exec-with-claude-code):

```bash
# Claude Code driving a headless Playwright MCP browser
QA_AI_ADAPTER=exec QA_AGENT_AUTH=cdp-attach \
QA_AGENT_CMD="claude -p --output-format json --mcp-config ./qa-mcp.json --allowed-tools mcp__playwright" \
  npx playwright-spec-for-ai-agent judge --page=dashboard

# Codex, with the server configured in ~/.codex/config.toml
QA_AI_ADAPTER=exec QA_AGENT_AUTH=cdp-attach \
QA_AGENT_CMD="codex exec -" \
  npx playwright-spec-for-ai-agent judge --page=pricing
```

`qa-mcp.json` needs no CDP endpoint of its own:

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--isolated", "--headless"]
    }
  }
}
```

For Codex, use the [TOML configuration recipe](../how-to/run-an-adapter.md#exec-with-codex),
including the runtime endpoint environment allowlist. The `npx` MCP example
resolves a package when run; pin a tested version for reproducible execution.

The adapter accepts stage JSON directly, or unwraps a `result` object/string
such as Claude Code's JSON output. A string result may contain one fenced JSON
block. It does not decode Codex JSON event streams such as
`item.completed`/`agent_message`. The Codex recipe deliberately omits `--json`
and requires the CLI's final answer on stdout. Use an output wrapper or custom
adapter if your CLI version cannot meet that contract. These are configuration
recipes, not a claim of live validation across CLI/MCP versions.

When the CLI ends with any status but 0, `judge` tries the session again in a fresh
browser, up to two times. It does not after 126 and 127, which a shell gives for a
program that it may not run or cannot find. A wrapper can end with 127 itself for
anything else that only you can fix.

A CLI whose browser cannot attach to ours should leave `QA_AGENT_AUTH` unset. It
then authenticates itself and the prompt carries staging credentials, which
`judge` warns about. This mode is local-only and is rejected by Browserbase judge.

### `fixture`

Offline, deterministic, shape-correct stage output: no model, no network. It is
what `demo` and the pipeline tests run on.

| Variable          | Default | Effect                                                                              |
| ----------------- | ------- | ------------------------------------------------------------------------------------ |
| `QA_FIXTURE_DIR`  | unset   | Directory of `abstract.json`, `judge.json`, `review.json` replayed instead of the built-ins. |

The stage is inferred from the keys the caller required: `livePlan` or `documents`
→ abstract, `criteria` or `overallReview` → review, otherwise judge. `QA_FIXTURE_DIR` is
per-stage — a missing `<stage>.json` falls back to that stage's built-in
fixture, so you can pin only the stage you care about. A `QA_FIXTURE_DIR` that
does not exist at all is an environment error.

The built-in fixtures read the prompt they were handed, which is what lets
`QA_AI_ADAPTER=fixture` drive any project's pipeline rather than only the
bundled demo:

| Stage      | Built-in output                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `abstract` | One `livePlan` block per real scenario/test parsed from the prompt's `## Payload` JSON, and `Read when: always` for every document. With no parseable payload, one block that names no test. |
| `judge`    | `status: "manual_review"`, `cause: "HARNESS_DEFECT"`, summary `Fixture adapter output — nothing was browsed or verified. Not a real verdict.` One check per `### <scenario> — <title>` heading found in the prompt, each `manual_review` with `confidence: "low"` and no evidence refs. |
| `review`   | `overallReview: "flagged"` with a `concern` on every criterion and no second look at any answer, echoing the `packetSha256` found in the prompt so the packet-digest gate sees the packet it reviewed. |

An offline run therefore can never be mistaken for a green verdict, and the
echoed titles exercise the real coverage gate instead of tripping it.

## Capability descriptor

Callers branch on what a backend declares, never on its name.

```js
{
  auth: "cdp-attach" | "self-prelogin" | "credentials-in-prompt",
  supportsMaxTurns: boolean,
  supportsToolsetDisable: boolean,
  supportsVideo: boolean,
  blocksEventLoop: boolean,
  browserTools: boolean,
}
```

Any field a backend omits falls back to the default below.

| Field                    | Type                  | Default                   | Read by                                                                                     |
| ------------------------ | --------------------- | ------------------------- | --------------------------------------------------------------------------------------------- |
| `auth`                   | one of three literals | `"credentials-in-prompt"` | `judge`, to pick the session path; `doctor`, to print it.                                       |
| `supportsMaxTurns`       | boolean               | `false`                   | `judge`: `false` passes `maxTurns: null` and skips the computed turn budget entirely.           |
| `supportsToolsetDisable` | boolean               | `false`                   | `benchmark`, to record whether the model had tools (`toolsDisabled`). The `hermes` adapter disables its own toolsets without reading it. |
| `supportsVideo`          | boolean               | `false`                   | `doctor`, to print `video=…`. Recording itself is gated by `QA_RECORD_VIDEO` plus a runner-launched browser, not by this field. |
| `blocksEventLoop`        | boolean               | `true`                    | Local `judge`: `false` runs the adapter in this process with the live request guards on. |
| `browserTools`           | boolean               | `false`                   | `judge`: `true`, together with `auth: "cdp-attach"`, gives the agent the runner's checkpoint, upload, and document tools, and runs a blocking adapter in a child process so that the live request guards work. |

For the local provider, `blocksEventLoop` and `browserTools` decide who watches
the requests. A `spawnSync` adapter freezes its process for the whole agent run,
so a Playwright `context.route` handler in that process could never be serviced
and the browser would stall waiting for it.

| Adapter                                               | Where it runs   | Request guards                                    |
| ----------------------------------------------------- | --------------- | ------------------------------------------------- |
| `claude`, `codex`, `stagehand` (`blocksEventLoop: false`) | This process    | Live: a forbidden request is stopped.             |
| `hermes`, `exec` with `cdp-attach` (`browserTools: true`) | A child process | Live.                                             |
| Any other blocking `cdp-attach` adapter               | This process    | After the run, from the recorded HAR: a forbidden request is found, not stopped. |

An adapter that drives its own browser (`self-prelogin`) or signs in by itself
(`credentials-in-prompt`) has neither. See
[Violation floors](../explanation/how-verdicts-are-decided.md#violation-floors).

Browserbase runs the agent in an isolated process, keeping the owning CDP
connection responsive even when the adapter blocks. It does not enable local
request guards or local HAR capture on the remote context. See
[Browserbase evidence and safety limits](../how-to/browserbase.md#evidence-and-safety-limits).

### Who can read the account

`judge` leaves a test out only when the runner itself captured the screen that says
why. How much it can capture depends on the adapter:

| Adapter                                               | What the session that reads the account gets                          |
| ----------------------------------------------------- | ---------------------------------------------------------------------- |
| `claude`, `codex`, `hermes`, `exec` with `cdp-attach` | The list of spec documents. It opens those it needs (`qa_read_document`), and every page it quotes is captured. |
| `stagehand` and other `cdp-attach` adapters without `browserTools` | All spec documents in the prompt. Only the page the session ends on is captured, so fewer tests can be left out. With Browserbase none is, as in the next row. |
| `aside`, `fixture`, `exec` without `cdp-attach`, and every adapter under `--credentials-in-prompt` | No session: the runner does not see the browser. Every test is judged, unless `--state=` chooses them. |

### What `auth` selects

| Value                    | Where the judge's session comes from                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `cdp-attach`             | The runner launches or attaches to a browser and hands the agent `BROWSER_CDP_URL` for the run. `--cdp-url=` / `QA_BROWSER_CDP_URL` outranks the `login` profile when both exist. |
| `self-prelogin`          | The adapter drives its own browser. The harness seeds a `storageState` into it, or calls `prelogin()`, and never sets `BROWSER_CDP_URL`. |
| `credentials-in-prompt`  | No session to hand over: staging credentials go into the prompt and therefore into the agent's session logs. `judge` prints a `[security]` warning. |

With the local provider, `judge --credentials-in-prompt` forces the last mode
whatever the adapter declares. Browserbase rejects that flag and any adapter
whose effective auth mode is not `cdp-attach`. Full setup for each local path is in
[Authenticate a judge run](../how-to/authentication.md).

Read the resolved descriptor with `doctor`:

```
PASS  adapter   codex (auth=cdp-attach maxTurns=false video=true blocksEventLoop=false)
```

## Timeouts

Every CLI adapter is bounded by wall clock. The default is 600000 ms (10
minutes). `judge` starts one AI session per test, and the bound is for one
session. A timeout surfaces as an environment error naming the variable to
raise.

| Adapter                   | Variable                | Default  |
| ------------------------- | ----------------------- | -------- |
| `hermes`                  | `HERMES_QA_TIMEOUT_MS`  | `600000` |
| `claude`, `codex`, `exec` | `QA_AGENT_TIMEOUT_MS`   | `600000` |
| `aside`                   | `ASIDE_QA_TIMEOUT_MS`   | `600000` |
| `fixture`                 | none                    | —        |

## Errors

| Message                                                        | Exit | Cause                                                     |
| -------------------------------------------------------------- | ---- | ----------------------------------------------------------- |
| `Unknown QA_AI_ADAPTER: "…".`                                   | 2    | Not a built-in name and not a module specifier.             |
| `QA_AI_ADAPTER module "…" was never loaded: call prepareAdapter() first.` | 2 | `runAgent` called without `await prepareAdapter()`. |
| `Hermes model is not configured. …`                             | 3    | No `HERMES_INFERENCE_MODEL` and no model in `config.yaml`.  |
| `QA_AI_ADAPTER=exec needs QA_AGENT_CMD (the agent CLI to run).`  | 3    | `exec` selected with no command.                            |
| `The claude adapter works only in the runner's browser, and this run has none.` | 3 | `--credentials-in-prompt` was given, or the login profile is missing. The same for `codex`. |
| `agent-browser command not found.`                              | 3    | `claude` or `codex` in the `judge` stage without `agent-browser`. |
| `agent-browser <version> is too old: …`                         | 3    | It is older than 0.44.0. Update it with `npm install -g agent-browser@latest`. |
| `agent-browser does not say its version, …`                     | 3    | `agent-browser --version` printed no version number, or did not answer within 30 seconds. |
| `The temp folder's path is too long for a socket: …`            | 3    | Set `TMPDIR` to a folder with a shorter path.                |
| `<Adapter> command not found: <command>.`                       | 3    | The CLI is not installed.                                   |
| `<Adapter> failed (exit <n>): …`                                | 3    | The CLI gave up; its own last lines follow, without the prompt, which Codex repeats. A used-up subscription says so there (`You've hit your usage limit`). Each test takes a session, and so do reading the account and the review. |
| `<Adapter> timed out after <n>ms.`                              | 3    | Wall-clock bound hit.                                       |
| `<Adapter> did not return valid JSON (required: …).`            | 4    | The CLI ran but its output is unusable.                     |

Exit codes are listed in [CLI reference](./cli.md). Symptom-by-symptom fixes are
in [Troubleshooting](../troubleshooting.md).

## Limits

- One module-specifier adapter per process. `prepareAdapter()` caches it, and
  changing `QA_AI_ADAPTER` mid-process re-imports.
- `runAgent` is synchronous. An adapter whose `run` returns a Promise works
  through `runAgentAsync`, which every pipeline stage uses.
- `supportsToolsetDisable` only describes an adapter; do not rely on it to change
  behaviour.
- `aside`, `claude`, and `codex` ignore `maxTurns` entirely.

## Related pages

- [Run an adapter](../how-to/run-an-adapter.md): prerequisites, configuration,
  commands, and verification for each built-in adapter.
- [Run QA in Browserbase](../how-to/browserbase.md): remote browser setup,
  compatible adapters, and evidence limitations.
- [Add an adapter](../how-to/add-an-adapter.md) — the module contract and the
  repository's contract test suite.
- [Authenticate a judge run](../how-to/authentication.md) — `login`,
  `storageState`, and `--cdp-url=`.
- [Artifacts reference](./artifacts.md) — what a run writes, including
  `agentMeta` and the runner-captured evidence.
- [Configuration reference](./configuration.md) — config keys and precedence.
- [Glossary](../glossary.md)
