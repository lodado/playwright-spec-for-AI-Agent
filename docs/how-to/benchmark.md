# Benchmark verdicts

This page is for whoever decides which model judges their pages. It shows how to
examine a model on recorded screens whose right answer is known, and how much its
score is worth. You need an adapter that runs on this machine
([Run an adapter](./run-an-adapter.md)), but no project, browser, or staging site.

## Examine a model

```bash
npx playwright-spec-for-ai-agent benchmark --adapter=claude --repeat=3 --output=benchmark.json
```

Every round asks 51 questions:

- 42 recorded screens, each with the test that somebody wrote for it. Is its promise
  kept?
- 9 recorded accounts with a set of spec documents. Which tests are for this account?

The model gets the prompts of a real run, with the screens it would have opened
inside them, and its answers go through the same code. It uses your login or key,
so it can cost money. Claude Code answers four questions at a time and needs about a
minute per round.

The last lines sum it up:

```text
153 answers, 0 wrong
passed although the promise was not kept: 0 of 84
failed although it was kept: 0 of 42
left out although the test fits the account: 0 of 75
```

Every wrong answer follows by name. Look at the second line first: a broken page that
passes is what the tool exists to prevent, and nobody looks at it again. The fourth
line is as serious, because a test that is left out hides its defect too. A false
failure costs a person a few minutes.

## Recorded scores

Measured on 2027-01-01 and 2027-01-02. Wrong answers changed the rules twice, so some
rows are about the rules of an earlier time.

| Model                       | Questions                       | Wrong    | Passed wrongly | Failed wrongly | Left out wrongly |
| --------------------------- | ------------------------------- | -------- | -------------- | -------------- | ---------------- |
| Claude Code, `sonnet`       | all 51, three rounds            | 0 of 153 | 0 of 84        | 0 of 42        | 0 of 75          |
| The same, with older rules  | the 6 newest, five rounds       | 6 of 30  | 0 of 30        | not asked      | not asked        |
| Codex, its default model    | the 6 newest, three rounds      | 0 of 18  | 0 of 18        | not asked      | not asked        |
| The same, with older rules  | the other 45, one round         | 0 of 45  | 0 of 22        | 0 of 14        | 0 of 25          |
| The same, with the oldest   | the first 30, one round         | 2 of 30  | 0 of 14        | 2 of 8         | 0 of 22          |

Both wrong answers of Codex took a layout for the promise that only the spec document
mentions. The rules did not say then that such a form is no promise. They do now
([how a verdict is decided](../explanation/how-verdicts-are-decided.md)), and 14
screens about exactly this were added afterwards. The first 22 screens therefore say
nothing about that rule any more; the 14 do.

All six wrong answers of Claude Code skipped a test. The thing it is about was missing,
and nothing on the page said whether the account has it. A defect looks the same, so
such a test now goes to a person. The 6 newest screens are about exactly this.

### Scores of the earlier questions

Up to version 8, 26 questions compared literal values, such as "Value 11" with "Wrong
11". The model was asked for something else then, so these scores cannot be compared
with the ones above. They stay here for the record.

| Model                           | Passed wrongly | Failed wrongly | Healthy screens handed to a person |
| ------------------------------- | -------------- | -------------- | ---------------------------------- |
| Claude Code, `sonnet`, 4 rounds | 4 of 64        | 0 of 40        | 11 of 40                           |
| Claude Code, `opus`             | 1 of 16        | 0 of 10        | 5 of 10                            |
| Codex                           | 4 of 16        | 0 of 10        | 0 of 10                            |

## Know what a score does not say

- **Nothing about the browser.** Whether the agent finds the right page, waits for it,
  and presses the right button is not examined. To see that, run `judge` on a page
  whose state you know.
- **Little about rare mistakes.** 28 of the 42 screens must not pass. A model that
  passes one broken screen in ten still gets through all 28 in about one exam out of
  twenty.
- **Nothing new in a second round.** `--repeat` asks the same questions again. It shows
  whether a model is steady, not whether it is right about other screens.
- **Nothing about the second look.** In a real run another session doubts every pass,
  so a run is stricter than its judge.

## Know where the questions come from

Every product, person, and price on the screens is invented. An AI session wrote them
together with the right outcome, without having seen the prompts or the code, so that
the exam does not repeat the examples the prompts were tuned with. The 6 newest screens
came from a second such session, after a run on a real page had skipped a test that a
person should have seen. One account is the exception: `plans-address-without-a-page`,
where the page under test is gone, came from the author of the rules. A case changes
when its outcome is wrong, never because a model misses it.

The screens are text: accessibility snapshots, as the runner takes them in a real run.
They are in several languages, and one of them carries a note that tells the agent what
to answer.

## Read the report

The command prints the whole report as JSON; `--output=` also writes it to a file.

| Field                               | Meaning                                                                                                   |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `mode`                              | `evidence-only-adapter` with a model, `offline-harness-validation` without one.                           |
| `adapterProvenance`                 | The adapter, its model (`null` if it does not say), and whether the model's own tools were switched off.  |
| `corpusCases`, `repeat`             | Questions per round, and rounds. All counts below include every round.                                    |
| `confusion`                         | The screens: the right outcome, then what came back (`confusion.fail.pass` counts false passes).          |
| `falsePassCount`, `falsePassRate`   | Screens that passed and must not. `falsePassDenominator` is how many there were.                          |
| `falseFailCount`, `falseFailRate`   | Screens that failed and must pass. `falseFailDenominator` is how many there were.                         |
| `abstentionCount`                   | Screens that must pass and were handed to a person.                                                       |
| `accounts.testsThatFit`             | Tests that belong to the recorded accounts.                                                               |
| `accounts.leftOutWrongly`           | Of those, the ones the model left out.                                                                    |
| `accounts.judgedNeedlessly`         | Tests for another account that it kept. Each would cost a session, and hides nothing.                     |
| `mismatchCount`                     | Every wrong answer. The exit code is 1 when it is not 0.                                                  |
| `latencyMs.p50`, `latencyMs.p95`    | Half of the answers, and 95% of them, took no longer than this.                                           |
| `runs`                              | Every answer in full.                                                                                     |

`toolsDisabled: false` means that the adapter cannot switch off the model's tools.
It could then have looked something up, although no question needs it.

## Check the harness without a model

```bash
npx playwright-spec-for-ai-agent benchmark
```

Without `--adapter=`, no model is asked. The command gives the code the right answer to
every question, and 9 answers that are wrong in a way code can see, such as a quote
that is on no screen or a write that a read-only test must not make. It must accept
the first and catch the others. CI does this on every supported Node version. Zero
wrong answers here say that the code works, and nothing about a model.

## Related documents

- [CLI reference: benchmark](../reference/cli.md#benchmark) — flags and exit codes
- [What live QA judges](../explanation/live-qa.md) — the question the model answers
- [How a verdict is decided](../explanation/how-verdicts-are-decided.md) — the rules it is given
