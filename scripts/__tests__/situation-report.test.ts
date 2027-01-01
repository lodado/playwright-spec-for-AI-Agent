// Regression coverage for scripts/situation-report.mjs: what every report says about the account of a run.
import { describe, expect, it } from "vitest";
import { describeResult, situationLines, summarizeSituation } from "../situation-report.mjs";
import { BASIC_ACCOUNT_LINES, BASIC_SITUATION } from "./situation-fixture.mjs";

/** The policy that lets the judge open a flow, but not take the step that confirms it. */
const NO_CONFIRM = "judgment-interaction-no-confirm";

const linesOf = (change: object, checks: object[] = []) =>
  Object.fromEntries(situationLines(summarizeSituation({ situation: { ...BASIC_SITUATION, ...change }, checks })));

describe("the situation in a report", () => {
  it("to be the account, the documents that were judged, and since when nobody judged the others", () => {
    expect(situationLines(summarizeSituation({ situation: BASIC_SITUATION }))).toEqual(BASIC_ACCOUNT_LINES);
  });

  it("to be what was left out and what was stopped, without a word of the account page", () => {
    const summary = summarizeSituation({ situation: BASIC_SITUATION });

    expect(summary).toMatchObject({
      leftOut: [{ item: "shows the contract", document: "enterprise", because: "plan: Basic" }],
      stopped: ["blocked-mutation POST /api/stats"],
    });
    expect(JSON.stringify(summary)).not.toContain("someone@example.com");
  });

  it("to be only the facts that a capture shows", () => {
    const facts = [...BASIC_SITUATION.facts, { name: "credits", value: "640", quotes: ["640"], captures: [] }];

    expect(linesOf({ facts }).Account).toBe("plan: Basic");
  });

  it.each([
    ["flag", "not read, --state chose the tests"],
    ["always", "not read, no test depends on it"],
    ["unknown", "not read, the runner had no signed-in browser of its own; every test was judged"],
    ["survey", "nothing that a capture shows"],
  ])("to be the reason when there is no fact to name (%s)", (source, account) => {
    expect(linesOf({ source, facts: [] }).Account).toBe(account);
  });

  it("to be no empty lines: nothing judged is said, and nothing missing is not", () => {
    const { documents, leftOut: [test] } = BASIC_SITUATION;
    const [enterprise] = documents.slice(2);

    expect(linesOf({ documents: [enterprise], leftOut: [test] }).Judged).toBe("nothing, no test fits this account");
    expect(linesOf({ documents: documents.slice(0, 2) })).not.toHaveProperty("Not judged");
  });

  it("to tell a run whose sessions did not get to work from one whose tests are all for another account", () => {
    const handedOut = { documents: [{ name: "enterprise", readWhen: "Enterprise.", tests: 2, judged: 0 }], leftOut: [] };
    const skip = (skipReason: string) => ({ result: "skip", skipReason });

    expect(linesOf(handedOut, [skip("blocked"), skip("blocked")]).Judged).toBe("nothing, every test that fits this account was skipped");
    expect(linesOf(handedOut, [skip("blocked"), skip("not-applicable")]).Judged).toBe("nothing, every test that fits this account was skipped");
    expect(linesOf(handedOut, [skip("not-applicable"), skip("not-applicable")]).Judged).toBe("nothing, no test fits this account");
  });

  it("to name the passes that nobody confirmed, and to say nothing when there is none", () => {
    const check = (item: string, result: string, liveRunPolicy: string) => ({ item, result, liveRunPolicy });
    const confirmed = check("opens the report", "pass", "executable-interaction");
    const unconfirmed = [check("sends the report", "pass", NO_CONFIRM), check("deletes the report", "pass", NO_CONFIRM)];

    expect(summarizeSituation({ situation: BASIC_SITUATION, checks: [confirmed, ...unconfirmed] }))
      .toMatchObject({ unconfirmed: ["sends the report", "deletes the report"] });
    expect(linesOf({}, [confirmed, ...unconfirmed])["Not confirmed"])
      .toBe("2 tests passed up to the step that confirms, where the policy stops the judge");
    expect(linesOf({}, [confirmed, check("sends the report", "fail", NO_CONFIRM)])).not.toHaveProperty("Not confirmed");
  });

  it("to be left out of a report on a judgment that version 8 wrote", () => {
    expect(summarizeSituation({ status: "pass" })).toBeNull();
    expect(situationLines(null)).toEqual([]);
  });
});

describe("the result of a check in a table", () => {
  it.each([
    ["a pass that saw the outcome", { result: "pass", liveRunPolicy: "executable-interaction" }, "pass"],
    ["a pass of a judgment that names no policy", { result: "pass" }, "pass"],
    ["a pass that stopped before the step that confirms", { result: "pass", liveRunPolicy: NO_CONFIRM }, "pass (not confirmed)"],
    ["a failure, which needs no confirming", { result: "fail", liveRunPolicy: NO_CONFIRM }, "fail"],
    ["a pass that somebody took back", { result: "manual_review", demotedFrom: "pass", liveRunPolicy: NO_CONFIRM }, "manual_review (was pass)"],
  ])("to be honest about %s", (_case, check, text) => {
    expect(describeResult(check)).toBe(text);
  });
});
