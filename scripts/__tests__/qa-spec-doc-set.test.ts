import { describe, expect, it } from "vitest";
import {
  applySpecDocUpdate,
  assertSpecDocsCurrent,
  compareSpecDocs,
  hashSpecDocs,
  listDocuments,
  planSpecDocUpdate,
  renderRunCopy,
} from "../qa-spec-doc-set.mjs";
import { currentDocTests } from "../qa-spec-doc.mjs";
import { parseSpecFile } from "../spec-annotation-reader.mjs";
import { UsageError } from "../errors.mjs";

const FILE = "active.spec.ts";
const WHERE = { page: "pricing", path: "e2e/pricing.qa-spec" };

type Files = Array<{ name: string; markdown: string }>;
type Tests = ReturnType<typeof currentDocTests>;

const testCode = (title: string, body = "") =>
  `  // @qa-live-policy: readonly\n  test("${title}", async ({ page }) => { await page.goto("/pricing"); ${body} });\n`;

/** Two describes in one file: what a Basic and what an Enterprise account sees. */
function source({ basic = ["Basic badge", "Pro upgrade"], enterprise = ["contract notice"], badgeBody = "", more = "" } = {}) {
  return `// @qa-scenario: ACTIVE
test.describe("Pricing, Basic", () => {
${basic.map(title => testCode(title, title === "Basic badge" ? badgeBody : "")).join("")}});
test.describe("Pricing, Enterprise", () => {
${enterprise.map(title => testCode(title)).join("")}});
${more}`;
}

const testsOf = (text = source(), file = FILE): Tests => currentDocTests({ scenarios: [parseSpecFile(file, text)] }, { [file]: text });

const BASIC = { name: "basic", readWhen: "The account is on Basic." };
const ENTERPRISE = { name: "enterprise", readWhen: "The account is on Enterprise." };

/** What the agent answers for the documents it is asked about. */
type Line = { id: string; name: string | null; tests: Tests };
type Head = { name?: string | null; readWhen: string; placeholder?: boolean };
const answer = (line: Line): Head => (line.tests.some(test => test.title === "contract notice") ? ENTERPRISE : BASIC);

/** One run of `spec-doc`. */
function update(files: Files, tests: Tests, options: { onConflict?: string; force?: boolean } = {}, heads: (line: Line) => Head = answer) {
  const comparison = compareSpecDocs(files, tests);
  const plan = planSpecDocUpdate(comparison, options);
  const result = applySpecDocUpdate(comparison, {
    page: "pricing",
    update: plan,
    written: new Map(plan.write.map(test => [test.checkId, { body: `Given: g\nWhen: w\nThen: shows ${test.title}; mutations: 0\nNever: n` }])),
    heads: new Map(plan.lines.map((line: Line) => [line.id, heads(line)])),
  });
  return { plan, ...result };
}

const fresh = () => update([], testsOf()).files;
const byName = (files: Files, name: string) => files.find(file => file.name === name)!.markdown;
const readWhen = (markdown: string) => /^Read when: (.*)$/m.exec(markdown)?.[1];
const titlesIn = (markdown: string) => [...markdown.matchAll(/^### [A-Z]+ — (.+)$/gm)].map(match => match[1]);
const layout = (files: Files) => Object.fromEntries(files.map(file => [file.name, titlesIn(file.markdown)]));
const asked = (plan: { lines: Array<{ name: string | null }> }) => plan.lines.map(line => line.name);
const edit = (files: Files, name: string, change: (markdown: string) => string): Files =>
  files.map(file => (file.name === name ? { ...file, markdown: change(file.markdown) } : file));

function blockOf(markdown: string, title: string) {
  const start = markdown.indexOf(`### ACTIVE — ${title}`);
  const next = markdown.indexOf("\n### ", start + 1);
  return markdown.slice(start, next === -1 ? undefined : next + 1);
}

/** What a person does to reassign a test: cut its block here, paste it there. */
function move(files: Files, title: string, from: string, to: string) {
  const block = blockOf(byName(files, from), title);
  return edit(edit(files, from, text => text.replace(block, "")), to, text => `${text.trimEnd()}\n\n${block}`);
}

function refusal(files: Files, tests: Tests) {
  try {
    assertSpecDocsCurrent(files, tests, WHERE);
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    return error as UsageError;
  }
  return expect.unreachable();
}

describe("the spec documents of a page that has none yet", () => {
  it("to be one per top-level describe, with every test in exactly one of them", () => {
    const { plan, files } = update([], testsOf());

    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade"], enterprise: ["contract notice"] });
    expect(plan.lines.map((line: Line) => line.tests.map(test => test.title))).toEqual([["Basic badge", "Pro upgrade"], ["contract notice"]]);
    expect(asked(plan)).toEqual([null, null]);
  });

  it("to say at the top when to read them, and to be ready for the judge", () => {
    const files = fresh();

    expect(byName(files, "basic").startsWith("# basic\n")).toBe(true);
    expect(readWhen(byName(files, "basic"))).toBe("The account is on Basic.");
    expect(readWhen(byName(files, "enterprise"))).toBe("The account is on Enterprise.");
    expect(() => assertSpecDocsCurrent(files, testsOf(), WHERE)).not.toThrow();
  });

  it("to be separate for two files that use the same describe title", () => {
    const spec = { scenarios: [parseSpecFile("a.spec.ts", source()), parseSpecFile("b.spec.ts", source().replace("ACTIVE", "FREE"))] };
    const tests = currentDocTests(spec, { "a.spec.ts": source(), "b.spec.ts": source() });
    expect(update([], tests).files).toHaveLength(4);
  });

  it("to be one for the tests of a file that stand outside any describe", () => {
    const loose = `${testCode("page title")}${testCode("page footer")}`;
    const { files } = update([], testsOf(source({ more: loose })), {}, line => (line.tests[0].title === "page title" ? { name: "everyone", readWhen: "always" } : answer(line)));
    expect(layout(files)).toEqual({
      basic: ["Basic badge", "Pro upgrade"],
      enterprise: ["contract notice"],
      everyone: ["page title", "page footer"],
    });
  });

  it("to be refused by the judge, naming the folder and the command that writes them", () => {
    const error = refusal([], testsOf());
    expect(error.message).toContain("e2e/pricing.qa-spec");
    expect(error.hint).toContain("spec-doc --page=pricing");
  });
});

describe("the file name of a new document", () => {
  const nameFor = (name: string | null | undefined, existing: Files = []) =>
    update(existing, testsOf(source({ enterprise: [] })), {}, () => ({ ...BASIC, name })).files.map(file => file.name);

  it.each([
    ["Trial Ends_Soon!", "trial-ends-soon"],
    ["../../etc/passwd", "etc-passwd"],
    ["free.md", "free"],
  ])("to keep only letters, digits and hyphens of %j", (name, expected) => {
    expect(nameFor(name)).toEqual([expected]);
  });

  it.each([null, undefined, "", "무료", "..."])("to fall back on the scenario when the agent's name is %j", name => {
    expect(nameFor(name)).toEqual(["active"]);
  });

  it("to be numbered when the name is taken, also by a file of notes", () => {
    const notes = { name: "free", markdown: "# How we test the free plan\n" };
    expect(update([notes], testsOf(), {}, () => ({ name: "Free", readWhen: "r" })).files.map(file => file.name)).toEqual(["free", "free-2", "free-3"]);
  });

  it("to never change again, whatever the agent calls it later", () => {
    const { files } = update(fresh(), testsOf(source({ badgeBody: "await page.reload();" })), {}, () => ({ name: "renamed", readWhen: "changed" }));
    expect(files.map(file => file.name)).toEqual(["basic", "enterprise"]);
  });
});

describe("a `Read when` line the agent did not write", () => {
  // `always` is the safe side: the tests are judged, and each session says itself when one does not apply.
  it("to be `always`, and to be asked for again on the next run only", () => {
    const silent = update([], testsOf(), {}, line => (answer(line) === BASIC ? { readWhen: "always", placeholder: true, name: "basic" } : ENTERPRISE));
    expect(readWhen(byName(silent.files, "basic"))).toBe("always");
    expect(() => assertSpecDocsCurrent(silent.files, testsOf(), WHERE)).not.toThrow();

    const second = update(silent.files, testsOf());
    expect(asked(second.plan)).toEqual(["basic"]);
    expect(readWhen(byName(second.files, "basic"))).toBe("The account is on Basic.");
    expect(update(second.files, testsOf()).plan.lines).toEqual([]);
  });
});

describe("the documents after nothing changed", () => {
  it("to ask for nothing and change no byte", () => {
    const { plan, files, deleted } = update(fresh(), testsOf());
    expect(plan).toMatchObject({ write: [], keep: [], remove: [], conflicts: [], lines: [], notices: [] });
    expect(files).toEqual(fresh());
    expect(deleted).toEqual([]);
  });
});

describe("a block a person moved to another document", () => {
  const moved = () => move(fresh(), "Pro upgrade", "basic", "enterprise");

  it("to stay there, with only the `Read when` lines of both documents written again", () => {
    const { plan, files } = update(moved(), testsOf(), {}, line => ({ readWhen: `For ${line.tests.map(test => test.title).join(", ")}.` }));

    expect(layout(files)).toEqual({ basic: ["Basic badge"], enterprise: ["contract notice", "Pro upgrade"] });
    expect(plan.write).toEqual([]);
    expect(asked(plan)).toEqual(["basic", "enterprise"]);
    expect(readWhen(byName(files, "basic"))).toBe("For Basic badge.");
    expect(blockOf(byName(files, "enterprise"), "Pro upgrade").trimEnd()).toBe(blockOf(byName(fresh(), "basic"), "Pro upgrade").trimEnd());
  });

  // The old line says when to read the tests that were there before, so a test
  // that moved could be left out of a run it belongs to.
  it("to stop the judge until the lines fit, naming both documents", () => {
    const error = refusal(moved(), testsOf());
    expect(error.message).toContain("basic.md");
    expect(error.message).toContain("enterprise.md");
    expect(error.hint).toContain("spec-doc --page=pricing");
  });

  it("to be accepted by the judge once the person wrote the lines", () => {
    const files = edit(
      edit(moved(), "basic", text => text.replace("on Basic.", "on Basic, monthly.")),
      "enterprise",
      text => text.replace("on Enterprise.", "on Enterprise, or on Basic.")
    );
    expect(() => assertSpecDocsCurrent(files, testsOf(), WHERE)).not.toThrow();
  });

  it("to be followed by a new test written after it", () => {
    const { files } = update(moved(), testsOf(source({ basic: ["Basic badge", "Pro upgrade", "Team upgrade"] })));
    expect(layout(files)).toEqual({ basic: ["Basic badge"], enterprise: ["contract notice", "Pro upgrade", "Team upgrade"] });
  });
});

/** The folder after a person corrected the line and the sentence of the Enterprise document. */
const corrected = () => edit(fresh(), "enterprise", text => text
  .replace("on Enterprise.", "on Enterprise or Custom.")
  .replace("shows contract notice;", "shows when the contract ends;"));

/** The pages of two spec files, each with one describe that has the title "Pricing, Basic". */
function twoFiles({ first = ["Basic badge", "Pro upgrade"], second = ["trial banner"], scenario = "TRIAL" } = {}) {
  const sources = {
    "a.spec.ts": source({ basic: first, enterprise: [] }),
    "b.spec.ts": source({ basic: second, enterprise: [] }).replace("ACTIVE", scenario),
  };
  return currentDocTests({ scenarios: Object.entries(sources).map(([file, text]) => parseSpecFile(file, text)) }, sources);
}

describe("a test that moved to another file, into a describe of the same title", () => {
  const head = (line: Line): Head => {
    const titles = line.tests.map(test => test.title);
    return { name: titles.includes("trial banner") ? "trial" : "basic", readWhen: `For ${titles.join(", ")}.` };
  };
  const before = (scenario?: string) => update([], twoFiles({ scenario }), {}, head).files;
  const after = (scenario?: string) => twoFiles({ first: ["Basic badge"], second: ["trial banner", "Pro upgrade"], scenario });
  const correctedUpgrade = (files: Files) => edit(files, "basic", text => text.replace("shows Pro upgrade;", "offers the better plan;"));

  // Left where it was, a test of trial accounts would only be judged on Basic ones.
  it("to be written again in the document of its new describe when that is for another scenario", () => {
    const { plan, files } = update(before(), after(), {}, head);

    expect(layout(files)).toEqual({ basic: ["Basic badge"], trial: ["trial banner", "Pro upgrade"] });
    expect(plan.write.map(test => test.title)).toEqual(["Pro upgrade"]);
    expect(asked(plan)).toEqual(["basic", "trial"]);
    expect(readWhen(byName(files, "basic"))).toBe("For Basic badge.");
    expect(byName(files, "trial")).toContain("### TRIAL — Pro upgrade");
    expect(() => assertSpecDocsCurrent(files, after(), WHERE)).not.toThrow();
  });

  it("to take its sentences along, corrected ones too, when the scenario is the same", () => {
    const { plan, files } = update(correctedUpgrade(before("ACTIVE")), after("ACTIVE"), {}, head);

    expect(plan).toMatchObject({ write: [], conflicts: [], lines: [{ name: "basic" }, { name: "trial" }] });
    expect(layout(files)).toEqual({ basic: ["Basic badge"], trial: ["trial banner", "Pro upgrade"] });
    expect(byName(files, "trial")).toContain("offers the better plan;");
    expect(update(files, after("ACTIVE"), {}, head).files).toEqual(files);
  });

  it("to never replace corrected sentences without asking, and to take them along when told to", () => {
    expect(update(correctedUpgrade(before()), after(), {}, head).plan.conflicts).toEqual([
      { title: "Pro upgrade", reason: "its scenario changed from ACTIVE to TRIAL" },
    ]);
    const { files } = update(correctedUpgrade(before()), after(), { onConflict: "keep" }, head);
    expect(layout(files)).toEqual({ basic: ["Basic badge"], trial: ["trial banner", "Pro upgrade"] });
    expect(byName(files, "trial")).toContain("offers the better plan;");
  });

  it("to be named with the line it stands under now, when a person wrote that line", () => {
    const ownLine = (files: Files) => edit(files, "trial", text => text.replace(/<!-- qa-spec-doc .*-->\n\nRead when: .*/, "Read when: a trial is running."));
    const { plan, files } = update(ownLine(before("ACTIVE")), after("ACTIVE"), {}, head);
    expect(plan.notices).toEqual(["trial"]);
    expect(readWhen(byName(files, "trial"))).toBe("a trial is running.");
    expect(titlesIn(byName(files, "trial"))).toEqual(["trial banner", "Pro upgrade"]);
  });

  it("to leave no empty document behind", () => {
    const { files, deleted } = update(before(), twoFiles({ first: [], second: ["trial banner", "Basic badge", "Pro upgrade"] }), {}, head);
    expect(layout(files)).toEqual({ trial: ["trial banner", "Basic badge", "Pro upgrade"] });
    expect(deleted).toEqual(["basic"]);
  });
});

describe("a test that moved to another describe of its file", () => {
  it("to be written again in the document of that describe", () => {
    const { plan, files } = update(fresh(), testsOf(source({ basic: ["Basic badge"], enterprise: ["contract notice", "Pro upgrade"] })));
    expect(plan.write.map(test => test.title)).toEqual(["Pro upgrade"]);
    expect(layout(files)).toEqual({ basic: ["Basic badge"], enterprise: ["contract notice", "Pro upgrade"] });
    expect(asked(plan)).toEqual(["basic", "enterprise"]);
  });

  it("to get a document of its own when that describe has none", () => {
    const more = `test.describe("Pricing, Free", () => {\n${testCode("Pro upgrade")}});\n`;
    const heads = (line: Line) => (line.name ? answer(line) : { name: "free", readWhen: "The account is on Free." });
    const { files } = update(fresh(), testsOf(source({ basic: ["Basic badge"], more })), {}, heads);
    expect(layout(files)).toEqual({ basic: ["Basic badge"], enterprise: ["contract notice"], free: ["Pro upgrade"] });
  });

  it("to stay where a person put it when the describe was only retitled", () => {
    const moved = move(fresh(), "Pro upgrade", "basic", "enterprise");
    const { files, deleted } = update(moved, testsOf(source().replace('"Pricing, Basic"', '"Pricing, Basic plan"')));
    expect(layout(files)).toEqual({ basic: ["Basic badge"], enterprise: ["contract notice", "Pro upgrade"] });
    expect(deleted).toEqual([]);
  });
});

// `Given` and `Read when` say which account a test is for. They may be wrong once it is for another one.
describe("a `@qa-scenario` that was corrected", () => {
  const reassigned = () => testsOf(source().replace("ACTIVE", "PAID"));
  const all = ["Basic badge", "Pro upgrade", "contract notice"];

  it("to have the sentences and the lines of its tests written again, in the documents they are in", () => {
    expect(refusal(fresh(), reassigned()).message).toMatch(/contract notice.*has another scenario now/s);

    const { plan, files } = update(fresh(), reassigned(), {}, line => ({ readWhen: `Paid: ${line.tests.length}.` }));

    expect(plan.write.map(test => test.title)).toEqual(all);
    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade"], enterprise: ["contract notice"] });
    expect(byName(files, "basic")).toContain("### PAID — Basic badge");
    expect(files.map(file => readWhen(file.markdown))).toEqual(["Paid: 2.", "Paid: 1."]);
    expect(() => assertSpecDocsCurrent(files, reassigned(), WHERE)).not.toThrow();
  });

  it("to ask before it touches a corrected sentence, and to name the corrected line above one it keeps", () => {
    expect(update(corrected(), reassigned()).plan.conflicts).toEqual([
      { title: "contract notice", reason: "its scenario changed from ACTIVE to PAID" },
    ]);

    const { plan, files } = update(corrected(), reassigned(), { onConflict: "keep" });
    expect(plan.notices).toEqual(["enterprise"]);
    expect(readWhen(byName(files, "enterprise"))).toBe("The account is on Enterprise or Custom.");
    expect(byName(files, "enterprise")).toMatch(/### PAID — contract notice[\s\S]*shows when the contract ends;/);
    expect(() => assertSpecDocsCurrent(files, reassigned(), WHERE)).not.toThrow();
  });
});

describe("tests whose spec file was renamed", () => {
  const renamed = testsOf(source(), "pricing.spec.ts");

  it("to keep their blocks, their documents and every corrected text, without the agent", () => {
    expect(refusal(corrected(), renamed).message).toMatch(/contract notice.*is in another file now/s);

    const { plan, files, deleted } = update(corrected(), renamed);

    expect(plan).toMatchObject({ write: [], remove: [], conflicts: [], lines: [], notices: [], deserted: [] });
    expect(plan.renamed.map(test => test.title)).toEqual(["Basic badge", "Pro upgrade", "contract notice"]);
    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade"], enterprise: ["contract notice"] });
    expect(deleted).toEqual([]);
    expect(readWhen(byName(files, "enterprise"))).toBe("The account is on Enterprise or Custom.");
    expect(byName(files, "enterprise")).toContain("shows when the contract ends;");
    expect(byName(files, "basic")).toContain("Policy: readonly · Source: pricing.spec.ts");
    expect(() => assertSpecDocsCurrent(files, renamed, WHERE)).not.toThrow();
    expect(update(files, renamed)).toMatchObject({ files, plan: { renamed: [] } });
  });

  it("to still ask before a corrected sentence is written again", () => {
    const { files } = update(corrected(), renamed);
    const changed = testsOf(source({ enterprise: [] }) + `test.describe("Pricing, Enterprise", () => {\n${testCode("contract notice", "await page.reload();")}});\n`, "pricing.spec.ts");
    expect(update(files, changed).plan.conflicts).toEqual([{ title: "contract notice", reason: "its test changed" }]);
  });

  it("to have a placeholder written at last", () => {
    const unwritten = edit(fresh(), "enterprise", text => text.replace(/(<!-- qa-spec \{.*)\} -->/, '$1,"placeholder":true} -->'));
    expect(update(unwritten, renamed).plan.write.map(test => test.title)).toEqual(["contract notice"]);
  });

  describe("and have a twin in another file", () => {
    const twins = (...places: Array<[string, string]>) => currentDocTests(
      { scenarios: places.map(([file, scenario]) => parseSpecFile(file, source({ enterprise: [] }).replace("ACTIVE", scenario))) },
      Object.fromEntries(places.map(([file]) => [file, source({ enterprise: [] })]))
    );
    const documents = () => {
      const names = ["basic", "trial"];
      return update([], twins(["a.spec.ts", "ACTIVE"], ["b.spec.ts", "TRIAL"]), {}, () => ({ name: names[0], readWhen: `On ${names.shift()}.` })).files;
    };

    it("to stay in the document of their scenario", () => {
      const { files, plan } = update(documents(), twins(["z.spec.ts", "ACTIVE"], ["y.spec.ts", "TRIAL"]));
      expect(plan).toMatchObject({ write: [], lines: [] });
      expect(byName(files, "basic")).toContain("### ACTIVE — Basic badge");
      expect(byName(files, "trial")).toContain("### TRIAL — Basic badge");
    });

    // Either line may be the wrong one, and a wrong line leaves a test out without a word.
    it("to be written again when nothing says which one is which", () => {
      const { plan } = update(documents(), twins(["z.spec.ts", "PAID"], ["y.spec.ts", "FREE"]));
      expect(plan.renamed).toEqual([]);
      expect(plan.write).toHaveLength(4);
    });
  });
});

describe("a describe whose every test was retitled", () => {
  const retitled = () => testsOf(source({ enterprise: ["end of the contract"] }));
  const other = (line: Line) => ({ name: "enterprise", readWhen: `For ${line.tests.map(test => test.title).join(", ")}.` });

  it("to keep its document, whose line is written again for the new tests", () => {
    const { plan, files, deleted } = update(fresh(), retitled(), {}, other);
    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade"], enterprise: ["end of the contract"] });
    expect(asked(plan)).toEqual(["enterprise"]);
    expect(deleted).toEqual([]);
    expect(readWhen(byName(files, "enterprise"))).toBe("For end of the contract.");
    expect(byName(files, "enterprise").match(/# enterprise/g)).toHaveLength(1);
  });

  it("to keep the line a person corrected, and say that its tests changed", () => {
    const files = edit(fresh(), "enterprise", text => text.replace("on Enterprise.", "on Enterprise or Custom."));
    const after = update(files, retitled(), {}, other);
    expect(layout(after.files)).toEqual({ basic: ["Basic badge", "Pro upgrade"], enterprise: ["end of the contract"] });
    expect(readWhen(byName(after.files, "enterprise"))).toBe("The account is on Enterprise or Custom.");
    expect(after.plan).toMatchObject({ lines: [], notices: ["enterprise"] });
    expect(() => assertSpecDocsCurrent(after.files, retitled(), WHERE)).not.toThrow();
  });

  it("to stay where a person moved its tests", () => {
    const merged = move(fresh(), "contract notice", "enterprise", "basic");
    const { files } = update(merged, retitled(), {}, other);
    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade", "end of the contract"], enterprise: [] });
  });
});

describe("a describe that another one took the place of", () => {
  const replaced = () => testsOf(source({ enterprise: [], more: `test.describe("Pricing, Custom", () => {\n${testCode("price on request")}});\n` }));
  const custom = () => ({ name: "enterprise", readWhen: "The price is agreed." });

  it("to leave its file name to the new document", () => {
    const { files, deleted } = update(fresh(), replaced(), {}, custom);
    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade"], enterprise: ["price on request"] });
    expect(readWhen(byName(files, "enterprise"))).toBe("The price is agreed.");
    expect(deleted).toEqual([]);
  });

  it("to not hand a corrected line to tests of another situation, and to say that nobody reads it now", () => {
    const edited = edit(fresh(), "enterprise", text => text.replace("on Enterprise.", "on Enterprise or Custom."));
    const { files, plan } = update(edited, replaced(), {}, custom);
    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade"], enterprise: [], "enterprise-2": ["price on request"] });
    expect(plan.deserted).toEqual(["enterprise"]);
    expect(update(files, replaced(), {}, custom).plan.deserted).toEqual([]);
  });
});

/**
 * What Prettier makes of a document, with its three settings for prose: a blank
 * line after every comment, and the lines of a paragraph as they are, on one
 * line, or wrapped.
 */
const PROSE: Record<string, (paragraph: string) => string> = {
  preserve: text => text,
  never: text => text.replace(/\n> /g, " ").replace(/\n/g, " "),
  always: text => text.replace(/\n> /g, " ").split(/\s+/).reduce((lines, word) => {
    const last = lines.at(-1)!;
    return last && `${last} ${word}`.length > 40 ? [...lines, text.startsWith("> ") ? `> ${word}` : word] : [...lines.slice(0, -1), last ? `${last} ${word}` : word];
  }, [""]).join("\n"),
};
const prettify = (files: Files, prose: string) => files.map(file => ({
  ...file,
  markdown: `${file.markdown.trim().replace(/^(<!-- .* -->)\n(?!\n)/gm, "$1\n\n").split(/\n{2,}/).map(part => (/^(?:#|<!--)/.test(part) ? part : PROSE[prose](part))).join("\n\n")}\n`,
}));

describe.each(Object.keys(PROSE))("a folder that a formatter went over, proseWrap %s", prose => {
  const formatted = (files = fresh()) => prettify(files, prose);

  it("to be as good as before: accepted, with the same hash, nothing to do and no byte changed", () => {
    expect(() => assertSpecDocsCurrent(formatted(), testsOf(), WHERE)).not.toThrow();
    expect(hashSpecDocs(formatted())).toBe(hashSpecDocs(fresh()));
    const { plan, files } = update(formatted(), testsOf());
    expect(plan).toMatchObject({ write: [], keep: [], renamed: [], conflicts: [], lines: [], notices: [] });
    expect(files).toEqual(formatted());
  });

  it("to still refuse a line that was written for other tests", () => {
    const moved = formatted(move(fresh(), "Pro upgrade", "basic", "enterprise"));
    expect(refusal(moved, testsOf()).message).toMatch(/enterprise\.md \(its `Read when` line was written for other tests/);
  });

  it("to have that line written again when its tests change, in the place of the old one", () => {
    const { plan, files } = update(formatted(), testsOf(source({ basic: ["Basic badge", "Pro upgrade", "Team upgrade"] })));
    expect(asked(plan)).toEqual(["basic"]);
    expect(byName(files, "basic").match(/<!-- qa-spec-doc /g)).toHaveLength(1);
  });

  it("to still tell a person's words from the agent's", () => {
    const changed = testsOf(source({ badgeBody: "await page.reload();" }));
    const edited = edit(formatted(), "basic", text => text.replace(/Basic\s+badge;/, "the badge;"));
    expect(update(formatted(), changed).plan.write.map(test => test.title)).toEqual(["Basic badge"]);
    expect(update(edited, changed).plan.conflicts).toEqual([{ title: "Basic badge", reason: "its test changed" }]);
  });

  it("to delete a document whose last test is gone", () => {
    expect(update(formatted(), testsOf(source({ enterprise: [] }))).deleted).toEqual(["enterprise"]);
  });
});

describe("the title of a test", () => {
  // Markdown takes a `#` at the end of a heading for decoration, and a formatter drops it.
  it.each(["ends in a space ", "ends in a hard space\u00a0", "has  two spaces", "", "says *new* and 2 * 3", "ends in a #"])("to never block its own document: %j", title => {
    const tests = testsOf(source({ basic: [title] }));
    const { files } = update([], tests);
    const formatted = edit(files, "basic", text => text.replace("2 * 3", "2 \\* 3").replace("*new*", "_new_").replace(/^(### .*) #$/m, "$1"));

    expect(() => assertSpecDocsCurrent(formatted, tests, WHERE)).not.toThrow();
    expect(update(formatted, tests).plan).toMatchObject({ write: [], lines: [] });
  });
});

describe("a document a person created with moved blocks", () => {
  const head = (line: string) => `# upgrades\n\n${line}\n\n`;
  const split = (line: string) => {
    const block = blockOf(byName(fresh(), "basic"), "Pro upgrade");
    return [...edit(fresh(), "basic", text => text.replace(block, "")), { name: "upgrades", markdown: `${head(line)}${block}` }];
  };

  it("to have its missing line written by spec-doc, and to be refused by the judge until then", () => {
    const files = split("Tests about upgrades.");
    expect(refusal(files, testsOf()).message).toContain("upgrades.md");

    const after = update(files, testsOf(), {}, () => ({ readWhen: "The account can still upgrade." }));
    expect(asked(after.plan)).toEqual(["basic", "upgrades"]);
    expect(byName(after.files, "upgrades")).toContain("Tests about upgrades.");
    expect(readWhen(byName(after.files, "upgrades"))).toBe("The account can still upgrade.");
    expect(() => assertSpecDocsCurrent(after.files, testsOf(), WHERE)).not.toThrow();
  });

  it("to keep the line the person wrote, over several lines of text too", () => {
    const files = split("Read when: the account can\nstill upgrade.");
    const after = update(files, testsOf());
    expect(asked(after.plan)).toEqual(["basic"]);
    expect(byName(after.files, "upgrades")).toBe(byName(files, "upgrades"));
    expect(compareSpecDocs(files, testsOf()).documents.find(document => document.name === "upgrades")!.readWhen.text).toBe("the account can still upgrade.");
  });

  it.each([
    ["**Read when:** the account can still upgrade.", "the account can still upgrade."],
    ["__Read when__: the account can still upgrade.", "the account can still upgrade."],
    ["- Read when: the account can still upgrade.", "the account can still upgrade."],
    ["**Read when: the account can\nstill upgrade.**", "the account can still upgrade."],
    ["**Read when:** the account can **still upgrade**", "the account can **still upgrade**"],
  ])("to know the line however it is marked up: %s", (line, sentence) => {
    const after = update(split(line), testsOf());
    expect(asked(after.plan)).toEqual(["basic"]);
    expect(listDocuments(assertSpecDocsCurrent(after.files, testsOf(), WHERE)).map(document => document.readWhen)).toContain(sentence);
  });
});

describe("a `Read when` line a person edited", () => {
  const edited = () => edit(fresh(), "basic", text => text.replace("The account is on Basic.", "Basic, and not cancelled."));
  const grown = () => testsOf(source({ basic: ["Basic badge", "Pro upgrade", "Team upgrade"] }));

  it("to be kept when its tests change, and reported once", () => {
    const { plan, files } = update(edited(), grown());
    expect(readWhen(byName(files, "basic"))).toBe("Basic, and not cancelled.");
    expect(plan.lines).toEqual([]);
    expect(plan.notices).toEqual(["basic"]);
    expect(update(files, grown()).plan.notices).toEqual([]);
  });

  it("to still count as edited afterwards, under --force too", () => {
    const { files } = update(edited(), grown());
    const { plan } = update(files, grown(), { force: true });
    expect(asked(plan)).toEqual(["enterprise"]);
  });
});

describe("tests that come and go", () => {
  it("to put a new test into the document of its describe and leave the others alone", () => {
    const before = fresh();
    const { files, plan } = update(before, testsOf(source({ basic: ["Basic badge", "Annual switch", "Pro upgrade"] })));
    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade", "Annual switch"], enterprise: ["contract notice"] });
    expect(asked(plan)).toEqual(["basic"]);
    expect(byName(files, "enterprise")).toBe(byName(before, "enterprise"));
  });

  it("to give a new describe a document of its own", () => {
    const more = `test.describe("Pricing, Free", () => {\n${testCode("Free badge")}});\n`;
    const { files, plan } = update(fresh(), testsOf(source({ more })), {}, () => ({ name: "free", readWhen: "The account is on Free." }));
    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade"], enterprise: ["contract notice"], free: ["Free badge"] });
    expect(asked(plan)).toEqual([null]);
  });

  it("to delete a document whose last test is gone", () => {
    const { files, deleted, plan } = update(fresh(), testsOf(source({ enterprise: [] })));
    expect(layout(files)).toEqual({ basic: ["Basic badge", "Pro upgrade"] });
    expect(deleted).toEqual(["enterprise"]);
    expect(plan.lines).toEqual([]);
  });

  it.each([
    ["notes", (text: string) => text.replace("### ACTIVE", "Ask sales before changing this.\n\n### ACTIVE")],
    ["an edited `Read when` line", (text: string) => text.replace("on Enterprise.", "on Enterprise or Custom.")],
  ])("to keep the file when a person left %s in it", (_what, change) => {
    const { files, deleted } = update(edit(fresh(), "enterprise", change), testsOf(source({ enterprise: [] })));
    expect(deleted).toEqual([]);
    expect(titlesIn(byName(files, "enterprise"))).toEqual([]);
    expect(() => assertSpecDocsCurrent(files, testsOf(source({ enterprise: [] })), WHERE)).not.toThrow();
  });
});

describe("a file of notes in the folder", () => {
  it.each(["# Notes", "### Notes"])("to be no document: never changed, never asked for a line, never refused, under %s", heading => {
    const notes = { name: "notes", markdown: `${heading}\n\nThe annual price changes in March.\n` };
    const { files, plan } = update([...fresh(), notes], testsOf(source({ badgeBody: "await page.reload();" })));
    expect(byName(files, "notes")).toBe(notes.markdown);
    expect(asked(plan)).toEqual(["basic"]);
    expect(() => assertSpecDocsCurrent([...fresh(), notes], testsOf(), WHERE)).not.toThrow();
  });
});

describe("documents a person broke", () => {
  it("to be refused when a test is in two of them, naming both", () => {
    const block = blockOf(byName(fresh(), "basic"), "Pro upgrade");
    const message = refusal(edit(fresh(), "enterprise", text => `${text}\n${block}`), testsOf()).message;
    expect(message).toMatch(/Pro upgrade.*basic\.md.*enterprise\.md/s);
  });

  it("to be refused when a test is in none of them", () => {
    const block = blockOf(byName(fresh(), "basic"), "Pro upgrade");
    expect(refusal(edit(fresh(), "basic", text => text.replace(block, "")), testsOf()).message).toMatch(/Pro upgrade.*has no block/s);
  });

  // Two files pasted together: only one of the lines would be read.
  it("to be refused when one has two `Read when` lines, by spec-doc too", () => {
    const merged = [{ name: "basic", markdown: `${byName(fresh(), "basic")}\n${byName(fresh(), "enterprise")}` }];
    expect(refusal(merged, testsOf()).message).toMatch(/basic\.md.*2 `Read when` lines/s);
    expect(compareSpecDocs(merged, testsOf()).problems).toHaveLength(1);
  });

  it("to be refused when a `###` heading is tied to no test, naming the heading a note needs", () => {
    const noted = edit(fresh(), "basic", text => `${text}\n### Notes\n\nAsk sales first.\n`);
    expect(refusal(noted, testsOf()).message).toMatch(/basic\.md: "Notes".*`##`/s);
    expect(() => assertSpecDocsCurrent(edit(noted, "basic", text => text.replace("### Notes", "## Notes")), testsOf(), WHERE)).not.toThrow();
  });

  // It still has its `Read when` line, so it is a document and its test must not vanish from it.
  it("to be refused when the only block lost its comment", () => {
    const bare = edit(fresh(), "enterprise", text => text.replace(/<!-- qa-spec \{.*\n/, ""));
    expect(refusal(bare, testsOf()).message).toMatch(/enterprise\.md: "contract notice".*comment is missing/s);
  });

  it("to be refused when a line lost its sentence", () => {
    expect(refusal(edit(fresh(), "basic", text => text.replace("The account is on Basic.", "")), testsOf()).message).toMatch(/basic\.md.*`Read when`/s);
  });
});

describe("the hash of the documents", () => {
  const hash = (change: (files: Files) => Files) => hashSpecDocs(change(fresh()));
  const original = () => hashSpecDocs(fresh());

  it.each<[string, (files: Files) => Files]>([
    ["a sentence", files => edit(files, "basic", text => text.replace("shows Basic badge", "shows the badge"))],
    ["a `Read when` line", files => edit(files, "basic", text => text.replace("on Basic.", "on Basic, yearly."))],
    ["a document's name", files => files.map(file => (file.name === "basic" ? { ...file, name: "basic-plan" } : file))],
    ["the document of a test", files => move(files, "Pro upgrade", "basic", "enterprise")],
  ])("to change with %s", (_what, change) => {
    expect(hash(change)).not.toBe(original());
  });

  it("to be null while the folder has no document, only notes", () => {
    expect(hashSpecDocs([])).toBeNull();
    expect(hashSpecDocs([{ name: "notes", markdown: "# Notes\n" }])).toBeNull();
  });

  it("to ignore notes and the order the files were read in", () => {
    expect(hash(files => [...files, { name: "notes", markdown: "# Notes\n" }])).toBe(original());
    expect(hash(files => edit(files, "basic", text => text.replace("### ACTIVE", "Reviewed in May.\n\n### ACTIVE")))).toBe(original());
    expect(hash(files => [...files].reverse())).toBe(original());
  });
});

describe("the copy an agent reads", () => {
  it("to hold the blocks asked for, whichever document they are in", () => {
    const [badge, , notice] = testsOf();
    const copy = renderRunCopy(fresh(), [badge.checkId, notice.checkId]);
    expect(titlesIn(copy)).toEqual(["Basic badge", "contract notice"]);
    expect(copy).not.toContain("<!--");
  });
});

describe("the documents a survey chooses from", () => {
  const listed = (files: Files) => listDocuments(assertSpecDocsCurrent(files, testsOf(), WHERE));

  it("to be each document's line and what its tests take for granted, without what they expect", () => {
    const [badge, upgrade, notice] = testsOf();
    const entry = ({ checkId, scenarioId, title, context }: Tests[number]) => ({ checkId, scenarioId, title, context, given: "g" });

    expect(listed(fresh())).toEqual([
      { ...BASIC, tests: [entry(badge), entry(upgrade)] },
      { ...ENTERPRISE, tests: [entry(notice)] },
    ]);
    expect(badge.context).toEqual(["Pricing, Basic"]);
  });

  it("to be what a person made of them: the moved test, the new line, the longer precondition", () => {
    const moved = move(fresh(), "Pro upgrade", "basic", "enterprise");
    const edited = edit(moved, "enterprise", text => text
      .replace("on Enterprise.", "on Enterprise or Basic.")
      .replace("Given: g\n\nWhen: w\n\nThen: shows Pro", "Given: the plan is Basic\n- it renews monthly\nWhen: w\nThen: shows Pro"));

    const [basic, enterprise] = listed(update(edited, testsOf()).files);

    expect(basic.tests.map(test => test.title)).toEqual(["Basic badge"]);
    expect(enterprise.readWhen).toBe("The account is on Enterprise or Basic.");
    expect(enterprise.tests.map(({ title, given }) => [title, given])).toEqual([
      ["contract notice", "g"],
      ["Pro upgrade", "the plan is Basic it renews monthly"],
    ]);
  });

  it("to keep a precondition whole that was wrapped in front of a word like `when`", () => {
    const wrapped = edit(fresh(), "enterprise", text => text.replace("Given: g\n", "Given: the contract is the one\nwhen nothing was cancelled, and\nthen it was renewed\n"));
    const [, enterprise] = listed(wrapped);
    expect(enterprise.tests[0].given).toBe("the contract is the one when nothing was cancelled, and then it was renewed");
  });
});
