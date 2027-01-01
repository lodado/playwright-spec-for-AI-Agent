# What live QA judges

Last updated: 2027-01-01

This page is for someone who already has passing Playwright tests and wonders
what a second look at the same page can add. It explains the question the tool
asks, the principles that follow from it, and what it leaves to others. After
reading it you should be able to say why a renamed button passes, why a missing
one fails, and why a green run names the account it was green for.

## The question

CI makes up a situation and checks that the values are right. Live QA finds
itself in a situation and checks that the promise holds.

A CI test mocks the API, so it knows the answer: the account is on the Basic
plan, 340 credits are left, the button says "Switch to Pro". It can compare every
character. On staging none of that is known beforehand. The balance is whatever it
is today, the copy may have been edited this morning, and the account may have been
upgraded last week. A test that still compares characters fails on a page that is
fine.

What survives the change of data is the *promise*: what the title of the test
tells a user they will get. "The remaining credits are shown" is as true for 0 as
for 340, and false for `NaN`. That is the question the judge answers.

## Seven principles

**1. Judge the promise, not the wording.** Other words, numbers, dates, names, or
another layout do not fail a test. "Start Pro" keeps the promise of "Switch to
Pro", and the judge writes the difference into a note. Only a title that is about an
order, a limit, or a wording promises it: "newest first" does. A promise breaks when
the user does not get it: the information or control is missing, shows `undefined`
or an error, or contradicts what the page says elsewhere.

**2. Find the situation out instead of assuming it.** Nobody tells the tool which
plan the account has. Before the first test, one AI session reads the site and
writes down the facts it finds, each with the text that shows it. Configuration
may only point to the page where that is written.

**3. Judge only the tests for this situation.** A test for an Enterprise
subscriber says nothing about a page that a Basic subscriber sees. The tests of a
page are spread over several spec documents, one per situation, and the same
session decides which of them it has to read.

**4. In doubt, judge.** A test is left out only when a fact shows that it is meant
for another account, and a capture of the page shows that fact. A test judged for
nothing costs one session. A test left out by mistake hides a defect. For the same
reason a control that is missing is never a reason to leave its test out: that is
the defect the test exists for.

**5. The AI interprets, the code checks facts.** Whether "Start Pro" means
"Switch to Pro" is a question for a model. Whether the quoted text was on the
screen, whether a write was stopped, and whether a test was judged at all are
questions for code. Code never argues about meaning, and a model is never asked to
confirm a fact that code can look up.

**6. A verdict only goes down.** Nothing turns a doubt into a pass. The code lowers
a pass without evidence, a second AI session doubts every pass and every test that
was left out, and a person decides where two readings of a title lead to different
results, or where the page does not tell whether a missing thing should be there.

**7. A pass holds for its situation.** "Green" means: green for this account, with
the data it had. Every report about a page therefore starts with the account, and
names the documents that were not judged and when a run last did. The table over
all pages (`report`) gives their number. A verdict is only reused while the account
still needs the same tests.

## What a run does with them

1. `spec-doc` writes the spec documents, and a person reviews them
   ([pipeline](./pipeline.md#the-spec-documents)).
2. `judge` starts with the survey: one session reads the account, opens the
   documents that can fit it, and picks the tests.
3. Each of those tests gets a session and a browser of its own, which judges one
   promise.
4. `review` doubts the result.

[How a verdict is decided](./how-verdicts-are-decided.md) lists every rule that
the code adds on the way.

## What it does not do

- **It does not replace CI.** Exact values, rare states, and error handling belong
  into tests with mocked data, which cost nothing and give the same answer twice.
- **It does not cover plans the account does not have.** One run sees one account.
  The reports say what was not judged, so that the gap is known; to close it, run
  the page with another account.
- **It does not prove anything.** A model read the page. It can misjudge a title
  that says less than its author meant, so a title is worth writing as a promise:
  "shows an error when the card is declined" can be judged, "works" cannot.
- **It does not write by itself.** The survey changes nothing, and neither does a
  run whose tests only look. As soon as one judged test may interact, the guard that
  stops write requests is off for all tests of that run
  ([live policies](../reference/annotations.md#live-policy-values)). A rented browser
  has no such guard: there only the prompt forbids it.

## Related documents

- [The pipeline](./pipeline.md) — what each stage does, and why the work is split
- [How a verdict is decided](./how-verdicts-are-decided.md) — the rules that lower a verdict
- [The annotations reference](../reference/annotations.md) — what a test says about its live policy
- [Benchmark verdicts](../how-to/benchmark.md) — how well a model answers this question
