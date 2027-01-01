// What the survey is asked, and what its answer is worth. The expectations are the table in
// docs/explanation/how-verdicts-are-decided.md: a test is left out only on screen text the runner captured.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildSurveyPrompt,
  decideSituation,
  findAccountChange,
  needsSurvey,
  parseStateOverride,
  renderSurveyDocuments,
  scopeToChecks,
  SURVEY_CHECK_ID,
} from "../judge-situation.mjs";
import { NEVER_REACHED, RESULT_RULES } from "../judge-rules.mjs";
import { findCapturesOf } from "../judge-verdict.mjs";

const test = (checkId: string, scenarioId: string, title: string, given: string) =>
  ({ checkId, scenarioId, title, context: [`${scenarioId} page`], given });
const BASIC = {
  name: "basic",
  readWhen: "The account is on the Basic plan.",
  tests: [test("chk_a", "ACTIVE", "shows the plan", "The account is on Basic."), test("chk_b", "ACTIVE", "warns if credits are 0", "Credits are 0.")],
};
const ENTERPRISE = {
  name: "enterprise",
  readWhen: "The account is on the Enterprise plan.",
  tests: [test("chk_c", "ENTERPRISE", "shows the contract", "The account is on Enterprise.")],
};
const PUBLIC = { name: "public", readWhen: "always", tests: [test("chk_d", "PUBLIC", "shows the footer", "The page is open.")] };
const DOCUMENTS = [BASIC, ENTERPRISE, PUBLIC];

/** What the runner captured: screen text, and the file that shows it. */
const SCREEN = new Map([["Basic plan", "one.yaml"], ["640 credits", "two.yaml"]]);
const capturesOf = (quotes: string[]) => (quotes.every(quote => SCREEN.has(quote)) ? quotes.map(quote => SCREEN.get(quote)!) : []);

const PLAN = { name: "plan", value: "Basic", quotes: ["Basic plan"] };
const CREDITS = { name: "credits", value: "640", quotes: ["640 credits"] };
const INVENTED = { name: "contract", value: "none", quotes: ["No contract"] };
/** The answer of an agent that did everything right: a Basic account with credits left. */
const ANSWER = {
  page: "ok",
  facts: [PLAN, CREDITS, INVENTED],
  documents: [{ name: "basic", opened: true }, { name: "enterprise", opened: false, fact: "plan" }],
  tests: [{ id: "T1", applies: "yes" }, { id: "T2", applies: "no", fact: "credits" }],
};
const decide = (answer: unknown, opened: string[] | null = ["basic"]) =>
  decideSituation(answer, { documents: DOCUMENTS, opened, capturesOf });
const judged = (answer: unknown, opened?: string[] | null) => decide(answer, opened).checkIds;

describe("decideSituation as an answer whose every reason is on the screen", () => {
  it("to be the tests of the open document that fit, and the document that is read always", () => {
    expect(judged(ANSWER)).toEqual(["chk_a", "chk_d"]);
  });

  it("to be every test that is left out, with its document and the text that shows why", () => {
    expect(decide(ANSWER).leftOut).toEqual([
      { checkId: "chk_b", item: "warns if credits are 0", document: "basic", given: "Credits are 0.", because: { ...CREDITS, captures: ["two.yaml"] } },
      { checkId: "chk_c", item: "shows the contract", document: "enterprise", given: "The account is on Enterprise.", because: { ...PLAN, captures: ["one.yaml"] } },
    ]);
  });

  it("to be each document with the number of its tests that are judged", () => {
    expect(decide(ANSWER).documents).toEqual([
      { name: "basic", readWhen: BASIC.readWhen, tests: 2, judged: 1 },
      { name: "enterprise", readWhen: ENTERPRISE.readWhen, tests: 1, judged: 0 },
      { name: "public", readWhen: "always", tests: 1, judged: 1 },
    ]);
  });

  it("to be the facts, each with the captures that show it, and none for a fact nobody can find", () => {
    expect(decide(ANSWER).facts).toEqual([
      { ...PLAN, captures: ["one.yaml"] },
      { ...CREDITS, captures: ["two.yaml"] },
      { ...INVENTED, captures: [] },
    ]);
  });
});

describe("decideSituation as an answer that writes an essay into its facts", () => {
  // Every judge session reads the facts, so what a page talked the agent into must not fill its prompt.
  const LONG = "Basic ".repeat(50).trim();
  const SHORT = `${"Basic ".repeat(20).trim()}…`;

  it("to be short facts, still good as a reason under the name the agent gave", () => {
    const { facts, leftOut } = decide({
      ...ANSWER, facts: [{ ...PLAN, name: LONG, value: LONG }], documents: [], tests: [{ id: "T2", applies: "no", fact: LONG }],
    });

    expect(SHORT).toHaveLength(120);
    expect(facts).toEqual([{ name: SHORT, value: SHORT, quotes: PLAN.quotes, captures: ["one.yaml"] }]);
    expect(leftOut).toMatchObject([{ checkId: "chk_b", because: { name: SHORT } }]);
  });

  it("to be left as it is up to that length", () => {
    const value = "a".repeat(120);

    expect(decide({ ...ANSWER, facts: [{ ...PLAN, value }] }).facts[0].value).toBe(value);
  });

  it("to be the first twenty facts only, and no test left out for one after them", () => {
    const facts = Array.from({ length: 21 }, (_, index) => ({ ...CREDITS, name: `fact ${index + 1}` }));
    const leavingOut = (fact: string) => decide({ ...ANSWER, facts, documents: [], tests: [{ id: "T2", applies: "no", fact }] });

    expect(leavingOut("fact 20").leftOut).toMatchObject([{ checkId: "chk_b" }]);
    expect(leavingOut("fact 21")).toMatchObject({ facts: { length: 20 }, leftOut: [] });
  });
});

describe("decideSituation as an answer that names the person whose account it is", () => {
  // Issues and Slack messages name the facts. The agent is told to leave addresses out, and may forget it.
  const leavingOut = (facts: object[], fact: string) =>
    decide({ ...ANSWER, facts, documents: [], tests: [{ id: "T2", applies: "no", fact }] });

  it("to be the facts without the email address, also where the cut goes through it", () => {
    const name = "credits of kim@example.com";
    const { facts, leftOut } = leavingOut([{ ...CREDITS, name, value: `${"none ".repeat(21)}for kim@example.com` }], name);

    expect(facts).toMatchObject([{ name: "credits of [email address]", value: `${"none ".repeat(21)}for [email add…` }]);
    expect(leftOut).toMatchObject([{ checkId: "chk_b", because: { name: "credits of [email address]" } }]);
  });

  it("to be no reason when it gives one name to two addresses", () => {
    const owner = (value: string) => ({ ...CREDITS, name: "owner", value });

    expect(leavingOut([owner("kim@example.com"), owner("park@example.com")], "owner").leftOut).toEqual([]);
  });
});

describe("decideSituation as a closed document nobody showed a reason for", () => {
  const ALL = ["chk_a", "chk_c", "chk_d"];
  const closing = (entry: object | null) => ({ ...ANSWER, documents: [ANSWER.documents[0], ...(entry ? [entry] : [])] });

  it.each([
    ["the reason is text the runner never captured", { name: "enterprise", opened: false, fact: "contract" }],
    ["the reason is a fact the agent did not report", { name: "enterprise", opened: false, fact: "region" }],
    ["there is no reason", { name: "enterprise", opened: false }],
    ["the document is not in the answer", null],
    ["the agent says it opened it, and the runner never handed it out", { name: "enterprise", opened: true, fact: "plan" }],
  ])("to be its tests judged when %s", (_case, entry) => {
    expect(judged(closing(entry))).toEqual(ALL);
  });

  it("to be its tests judged when two answers about it contradict each other", () => {
    expect(judged({ ...ANSWER, documents: [...ANSWER.documents, { name: "enterprise", opened: true }] })).toEqual(ALL);
  });
});

describe("decideSituation as a test the agent is not sure to leave out", () => {
  const BOTH = ["chk_a", "chk_b", "chk_d"];
  const answering = (...entries: object[]) => ({ ...ANSWER, tests: [ANSWER.tests[0], ...entries] });

  it.each([
    ["it says yes", [{ id: "T2", applies: "yes" }]],
    ["it is unsure, also with a fact", [{ id: "T2", applies: "unsure", fact: "credits" }]],
    ["it says no without a captured reason", [{ id: "T2", applies: "no", fact: "contract" }]],
    ["it says nothing about the test", []],
    ["it gives two answers", [{ id: "T2", applies: "no", fact: "credits" }, { id: "T2", applies: "yes" }]],
    ["it uses a word nobody defined", [{ id: "T2", applies: "No", fact: "credits" }]],
  ])("to be judged when %s", (_case, entries) => {
    expect(judged(answering(...entries))).toEqual(BOTH);
  });

  it.each([
    ["is not on the screen", { value: "0", quotes: ["0 credits"] }],
    ["says something else, whatever it quotes", { value: "0", quotes: CREDITS.quotes }],
  ])("to be judged when a second fact of the name it gives %s, however late it comes", (_case, second) => {
    const between = Array.from({ length: 20 }, (_, index) => ({ ...PLAN, name: `fact ${index}` }));

    expect(judged({ ...ANSWER, facts: [...ANSWER.facts, { name: "credits", ...second }] })).toEqual(BOTH);
    expect(judged({ ...ANSWER, facts: [...ANSWER.facts, ...between, { name: "credits", ...second }] })).toEqual(BOTH);
  });

  it("to be left out when the same fact was read on two pages", () => {
    expect(judged({ ...ANSWER, facts: [...ANSWER.facts, CREDITS] })).toEqual(["chk_a", "chk_d"]);
  });
});

describe("decideSituation as an adapter that got every document in its prompt", () => {
  it("to be decided test by test, whatever it says about whole documents", () => {
    const tests = [{ id: "T1", applies: "yes" }, { id: "T2", applies: "unsure" }, { id: "T3", applies: "no", fact: "plan" }];

    expect(judged({ ...ANSWER, tests }, null)).toEqual(["chk_a", "chk_b", "chk_d"]);
    expect(judged({ ...ANSWER, tests: [] }, null)).toEqual(["chk_a", "chk_b", "chk_c", "chk_d"]);
  });
});

describe("decideSituation as an answer of whatever shape", () => {
  const junk = fc.constantFrom<unknown>("plan", "T1", "", 7, null, [], {});
  const factName = fc.constantFrom("plan", "credits", "contract", "region");
  const quotes = fc.oneof(
    { weight: 3, arbitrary: fc.array(fc.constantFrom("Basic plan", "640 credits"), { minLength: 1, maxLength: 2 }) },
    { weight: 1, arbitrary: fc.array(fc.constantFrom("Basic plan", "No contract", "", null), { maxLength: 3 }) },
    { weight: 1, arbitrary: junk },
  );
  const listOf = (entry: fc.Arbitrary<unknown>) => fc.oneof(
    { weight: 9, arbitrary: fc.array(fc.oneof({ weight: 9, arbitrary: entry }, { weight: 1, arbitrary: junk }), { maxLength: 4 }) },
    { weight: 1, arbitrary: junk },
  );
  const answer = fc.record({
    facts: listOf(fc.record({ name: factName, value: fc.constantFrom("Basic", 7, null), quotes })),
    documents: listOf(fc.record({ name: fc.constantFrom("basic", "enterprise", "public", "basic.md"), opened: fc.boolean(), fact: factName })),
    tests: listOf(fc.record({ id: fc.constantFrom("T1", "T2", "T3", "T4"), applies: fc.constantFrom("yes", "no", "unsure"), fact: factName })),
  }, { requiredKeys: [] });
  const opened = fc.oneof(fc.constant(null), fc.subarray(["basic", "enterprise"]));

  it("to leave out only tests with captured text as the reason, and to lose none without a word", () => {
    const sizes = new Set<number>();
    fc.assert(fc.property(fc.oneof({ weight: 19, arbitrary: answer }, { weight: 1, arbitrary: junk }), opened, (raw, names) => {
      const { checkIds, leftOut } = decide(raw, names);
      sizes.add(leftOut.length);

      expect([...checkIds, ...leftOut.map(({ checkId }) => checkId)].sort()).toEqual(["chk_a", "chk_b", "chk_c", "chk_d"]);
      expect(checkIds).toContain("chk_d");
      for (const { because } of leftOut) {
        expect(because.quotes).not.toEqual([]);
        expect(because.quotes.filter(quote => !SCREEN.has(quote))).toEqual([]);
      }
    }), { numRuns: 5000, seed: 20270101 });
    // Without this the property could hold because nothing is ever left out.
    expect(sizes).toEqual(new Set([0, 1, 2, 3]));
  });
});

describe("needsSurvey as the documents of a page", () => {
  it("to be true as soon as one of them is for some accounts only", () => {
    expect(needsSurvey([PUBLIC, BASIC])).toBe(true);
    expect(needsSurvey([BASIC])).toBe(true);
  });

  it("to be false for a page that is the same for everybody, and for one without tests", () => {
    expect(needsSurvey([PUBLIC, { ...PUBLIC, readWhen: " Always. " }])).toBe(false);
    expect(needsSurvey([])).toBe(false);
  });
});

const LOGIN = { authRequired: true, loginUrl: "https://app.test/login", email: "qa@app.test", password: "S3cret", targetUrl: "https://app.test/plans" };
const SURVEY = { stagingLogin: LOGIN, accountUrl: "https://app.test/me", documents: DOCUMENTS, opensDocuments: true };

describe("buildSurveyPrompt as an agent that can open documents", () => {
  const prompt = buildSurveyPrompt(SURVEY);

  it("to be the name, size and `Read when` line of each document it has to decide on, and no test", () => {
    expect(prompt.split("\n").filter(line => /^- (?:basic|enterprise|public)/.test(line))).toEqual([
      "- basic (2 tests): The account is on the Basic plan.",
      "- enterprise (1 test): The account is on the Enterprise plan.",
    ]);
    expect(prompt).not.toContain("shows the plan");
    expect(prompt).toContain("qa_read_document");
  });

  it("to be told which page it is about, which check id its captures have, and to change nothing", () => {
    expect(prompt).toContain("Target URL: https://app.test/plans");
    expect(prompt).toContain(`\`${SURVEY_CHECK_ID}\``);
    expect(prompt).toMatch(/Change nothing/);
  });
});

describe("buildSurveyPrompt as a site whose account page", () => {
  const LOOKS_FOR_IT = /Find the page of this site that shows/;

  it("to be opened first when the project names it", () => {
    const prompt = buildSurveyPrompt(SURVEY);

    expect(prompt).toContain("1. Open the account page https://app.test/me");
    expect(prompt).not.toMatch(LOOKS_FOR_IT);
  });

  it("to be looked for when nobody named it", () => {
    expect(buildSurveyPrompt({ ...SURVEY, accountUrl: null })).toMatch(LOOKS_FOR_IT);
  });

  it.each([null, SURVEY.accountUrl])("to be left alone on a page without a login, which has no account to read (%s)", accountUrl => {
    const prompt = buildSurveyPrompt({ ...SURVEY, accountUrl, stagingLogin: { ...LOGIN, authRequired: false } });

    expect(prompt).toContain("needs no login");
    expect(prompt).toContain("1. Open the target URL");
    expect(prompt).not.toMatch(/signed in|which state this account is in/);
  });
});

describe("buildSurveyPrompt as a page that cannot be judged", () => {
  const prompt = buildSurveyPrompt(SURVEY);

  // The survey ends the whole run there. A screen that one test reports as a defect must not stop the others.
  it("to be one of the screens on which no test can be judged either, and never a page that is gone", () => {
    expect(RESULT_RULES.filter(rule => rule.includes(NEVER_REACHED))).toEqual([expect.stringContaining('"skipReason": "blocked"')]);
    expect(prompt).toContain(`the content was never reached. ${NEVER_REACHED}`);
    expect(NEVER_REACHED).not.toContain("404");
    expect(prompt).toMatch(/Every other page is `ok`, .*a 404/);
  });

  it("to be no reason to stop when the documents are about that very screen", () => {
    expect(prompt).toContain("unless a document is about that very screen");
  });
});

describe("buildSurveyPrompt as a page that shows the name of its user", () => {
  // Quotes are looked up by whole words. A name glued to the next word tempts an agent to start its
  // quote inside one. Were such a fact to count for nothing, every test of a closed document would be judged.
  it("to be told to leave the name out of everything it writes down", () => {
    expect(buildSurveyPrompt(SURVEY)).toContain("Keep names of people and email addresses out of your whole answer");
  });

  it("to be shown how to quote without the name, and to be believed when it cuts only the name off", () => {
    const [, sentence, quote] = buildSurveyPrompt(SURVEY).match(/of "([^"]+)" quote "([^"]+)"/)!;
    const io = { fileExists: () => true, readText: () => `- heading "${sentence}" [level=1]` };

    expect(findCapturesOf([quote], ["page.yaml"], io)).toEqual(["page.yaml"]);
    expect(findCapturesOf([sentence.replace("kim", "")], ["page.yaml"], io)).toEqual(["page.yaml"]);
  });
});

describe("buildSurveyPrompt as a browser that is signed in already", () => {
  it("to be no place for the credentials", () => {
    const prompt = buildSurveyPrompt(SURVEY);

    expect(prompt).toContain("already signed in");
    for (const secret of [LOGIN.email, LOGIN.password]) expect(prompt).not.toContain(secret);
  });
});

describe("buildSurveyPrompt as an agent that cannot open documents", () => {
  it("to be the text of every document it has to decide on, and no command to open one", () => {
    const prompt = buildSurveyPrompt({ ...SURVEY, opensDocuments: false });

    for (const { text } of renderSurveyDocuments(DOCUMENTS)) expect(prompt).toContain(text);
    expect(prompt).not.toContain("qa_read_document");
    expect(prompt).not.toContain("shows the footer");
  });
});

describe("renderSurveyDocuments as what the agent reads of a document", () => {
  it("to be its tests by title and precondition, without what they expect, and none that is read always", () => {
    expect(renderSurveyDocuments(DOCUMENTS)).toEqual([
      {
        name: "basic",
        text: [
          "# basic", "Read when: The account is on the Basic plan.", "",
          "### T1 — shows the plan", "Group: ACTIVE page", "Given: The account is on Basic.", "",
          "### T2 — warns if credits are 0", "Group: ACTIVE page", "Given: Credits are 0.", "",
        ].join("\n"),
      },
      {
        name: "enterprise",
        text: [
          "# enterprise", "Read when: The account is on the Enterprise plan.", "",
          "### T3 — shows the contract", "Group: ENTERPRISE page", "Given: The account is on Enterprise.", "",
        ].join("\n"),
      },
    ]);
  });

  it("to have no group line for a test outside any describe", () => {
    const [{ text }] = renderSurveyDocuments([{ ...BASIC, tests: [{ ...BASIC.tests[0], context: [] }] }]);

    expect(text).not.toContain("Group:");
  });
});

describe("scopeToChecks as a person who chose the tests with --state", () => {
  it("to be the chosen tests, and the others with that choice as the reason", () => {
    const because = { name: "--state", value: "ENTERPRISE", quotes: [], captures: [] };

    expect(scopeToChecks(DOCUMENTS, ["chk_c", "chk_d"], because)).toEqual({
      facts: [],
      checkIds: ["chk_c", "chk_d"],
      documents: [
        { name: "basic", readWhen: BASIC.readWhen, tests: 2, judged: 0 },
        { name: "enterprise", readWhen: ENTERPRISE.readWhen, tests: 1, judged: 1 },
        { name: "public", readWhen: "always", tests: 1, judged: 1 },
      ],
      leftOut: [
        { checkId: "chk_a", item: "shows the plan", document: "basic", given: "The account is on Basic.", because },
        { checkId: "chk_b", item: "warns if credits are 0", document: "basic", given: "Credits are 0.", because },
      ],
    });
  });
});

describe("findAccountChange as a project that says which state its account is in", () => {
  const situation = decide(ANSWER);

  it("to be a note when none of that state's tests fits the account any more", () => {
    expect(findAccountChange("ENTERPRISE", DOCUMENTS, situation)).toBe(
      "this page expects the account state ENTERPRISE, but none of its tests fits this account (plan: Basic, credits: 640)",
    );
  });

  it.each([
    ["one of its tests is judged", "ACTIVE"],
    ["the page has no test for it", "TRIAL"],
    ["the project expects nothing", null],
  ])("to be nothing when %s", (_case, expected) => {
    expect(findAccountChange(expected, DOCUMENTS, situation)).toBeNull();
  });
});

describe("parseStateOverride as the command line", () => {
  it("to be the state a person names, and nothing without the flag", () => {
    expect(parseStateOverride(["--page=a", "--state=ACTIVE"])).toBe("ACTIVE");
    expect(parseStateOverride(["--page=a"])).toBeNull();
  });

  it("to be a usage error without a name", () => {
    expect(() => parseStateOverride(["--state="])).toThrow(expect.objectContaining({ exitCode: 2, message: "--state= needs a scenario id." }));
  });
});
