import { describe, expect, it } from "vitest";
import {
  applySpecDocUpdate,
  assertSpecDocsCurrent,
  compareSpecDocs,
  planSpecDocUpdate,
  renderRunCopy,
  unwrittenCheckIds,
} from "../qa-spec-doc-set.mjs";
import { currentDocTests } from "../qa-spec-doc.mjs";
import { parseSpecFile } from "../spec-annotation-reader.mjs";
import { UsageError } from "../errors.mjs";

// The blocks of one document. How a page's tests are split over documents is in qa-spec-doc-set.test.ts.
const FILE = "billing.spec.ts";

function source({
  sortBody = 'await expect(page.getByTestId("row-0")).toBeVisible();',
  exportPolicy = "safe-interaction",
  extra = "",
} = {}) {
  return `// @qa-scenario: ACTIVE
// @qa-page: billing
test.describe("Billing page", () => {
  // @qa-live-policy: readonly
  test("lists invoices newest first", async ({ page }) => {
    ${sortBody}
  });
  // @qa-live-policy: ${exportPolicy}
  test("exports the invoices", async ({ page }) => {
    await page.getByTestId("export").click();
  });
${extra}});
`;
}

function testsOf(text: string) {
  return currentDocTests({ scenarios: [parseSpecFile(FILE, text)] }, { [FILE]: text });
}

const BODY = {
  "lists invoices newest first":
    "Given: the billing page is open\nWhen: read the invoice dates\nThen: the newest invoice is first. mutations: 0\nNever: an older invoice is above a newer one",
  "exports the invoices":
    "Given: the billing page is open\nWhen: press Export\nThen: a message says the export started\nNever: no message appears",
} as Record<string, string>;

type Tests = ReturnType<typeof testsOf>;

/** The page's documents when all of its tests are in this one. */
const only = (markdown: string) => [{ name: "billing", markdown }];
const compareSpecDoc = (markdown: string | null, tests: Tests) => compareSpecDocs(markdown === null ? [] : only(markdown), tests);
const assertSpecDocCurrent = (markdown: string | null, tests: Tests, where: { page: string; path: string }) =>
  assertSpecDocsCurrent(markdown === null ? [] : only(markdown), tests, where);

function apply(markdown: string | null, tests: Tests, update: ReturnType<typeof planSpecDocUpdate>, written: Map<string, { body: string; placeholder?: boolean }>) {
  const heads = new Map(update.lines.map(line => [line.id, { name: "billing", readWhen: "always" }]));
  return applySpecDocUpdate(compareSpecDoc(markdown, tests), { page: "billing", update, written, heads }).files;
}

function write(markdown: string | null, tests: Tests, options = {}) {
  const update = planSpecDocUpdate(compareSpecDoc(markdown, tests), options);
  const written = new Map(
    update.write.map(test => [test.checkId, { body: BODY[test.title] ?? `Given: g\nWhen: w\nThen: t\nNever: n; mutations: 0` }])
  );
  const files = apply(markdown, tests, update, written);
  return { update, files, markdown: files.map(file => file.markdown).join("") };
}

/** The document as `spec-doc` leaves it for the unmodified source. */
function freshDoc() {
  return write(null, testsOf(source())).markdown;
}

function blockOf(markdown: string, title: string) {
  const start = markdown.indexOf(`### ACTIVE — ${title}`);
  const next = markdown.indexOf("\n### ", start + 1);
  return markdown.slice(start, next === -1 ? undefined : next + 1);
}

function titles(items: Array<{ title: string }>) {
  return items.map(item => item.title);
}

describe("the spec document of a page that has none yet", () => {
  it("to be written for every test, with the policy and source file a reviewer needs", () => {
    const { update, markdown } = write(null, testsOf(source()));
    expect(titles(update.write)).toEqual(["lists invoices newest first", "exports the invoices"]);
    expect(blockOf(markdown, "lists invoices newest first")).toContain("Policy: readonly · Source: billing.spec.ts");
    expect(blockOf(markdown, "lists invoices newest first")).toContain("Then: the newest invoice is first. mutations: 0");
    expect(blockOf(markdown, "exports the invoices")).toContain("Policy: safe-interaction · Source: billing.spec.ts");
  });

  // A formatter joins lines that no blank line keeps apart, and four sentences in one are none.
  it("to keep every sentence and comment a paragraph of its own, and the agent's own lines together", () => {
    const tests = testsOf(source()).slice(0, 1);
    const body = "**Given:** the page is open\n- with two invoices\nWhen: read the dates\n\nThen: the newest is first. mutations: 0\nNever: an older one is above it";
    const [{ markdown }] = apply(null, tests, planSpecDocUpdate(compareSpecDoc(null, tests), {}), new Map([[tests[0].checkId, { body }]]));
    const block = blockOf(markdown, "lists invoices newest first");

    expect(block.slice(block.indexOf(" -->") + 4)).toBe([
      "", "", "Policy: readonly · Source: billing.spec.ts",
      "", "**Given:** the page is open", "- with two invoices",
      "", "When: read the dates",
      "", "Then: the newest is first. mutations: 0",
      "", "Never: an older one is above it", "",
    ].join("\n"));
    expect(markdown).toMatch(/<!-- qa-spec-doc \{.*\} -->\n\nRead when: always\n\n> /);
  });
});

describe("the spec document after its tests are unchanged", () => {
  it("to be current, with nothing to write", () => {
    const { update, markdown } = write(freshDoc(), testsOf(source()));
    expect(update).toMatchObject({ write: [], keep: [], remove: [], conflicts: [] });
    expect(markdown).toBe(freshDoc());
  });

  it("to be current when only the indentation of a test body moved", () => {
    const reindented = source({ sortBody: '      await expect(page.getByTestId("row-0"))\n        .toBeVisible();'.replace("\n        ", "") });
    expect(titles(write(freshDoc(), testsOf(reindented)).update.write)).toEqual([]);
  });

  it("to be current after a person rewrites a sentence, and the sentence survives", () => {
    const edited = freshDoc().replace("the newest invoice is first.", "the newest invoice is on top.");
    expect(() => assertSpecDocCurrent(edited, testsOf(source()), { page: "billing", path: "x" })).not.toThrow();
    expect(write(edited, testsOf(source())).markdown).toBe(edited);
  });
});

describe("the spec document after one test body changes", () => {
  const changed = () => testsOf(source({ sortBody: 'await expect(page.getByTestId("row-1")).toBeVisible();' }));

  it("to be rewritten in that block only, byte for byte elsewhere", () => {
    const before = `${freshDoc()}`;
    const { update, markdown } = write(before, changed());
    expect(titles(update.write)).toEqual(["lists invoices newest first"]);
    expect(blockOf(markdown, "exports the invoices")).toBe(blockOf(before, "exports the invoices"));
    expect(markdown).not.toBe(before);
  });

  it("to keep the notes a person wrote outside the blocks", () => {
    const before = freshDoc().replace("### ACTIVE", "Reviewed by QA.\n\n### ACTIVE");
    expect(write(before, changed()).markdown).toContain("Reviewed by QA.\n\n### ACTIVE");
  });

  it("to be refused by the judge, naming the changed test and not the other", () => {
    try {
      assertSpecDocCurrent(freshDoc(), changed(), { page: "billing", path: "x" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError);
      expect((error as UsageError).message).toContain("lists invoices newest first");
      expect((error as UsageError).message).not.toContain("exports the invoices");
    }
  });
});

describe("a block a person edited whose test then changes", () => {
  const edited = () => freshDoc().replace("the newest invoice is first.", "the newest invoice is on top.");
  const changed = () => testsOf(source({ sortBody: 'await expect(page.getByTestId("row-1")).toBeVisible();' }));

  it("to be a conflict that writes nothing until someone decides", () => {
    const update = planSpecDocUpdate(compareSpecDoc(edited(), changed()), {});
    expect(titles(update.conflicts)).toEqual(["lists invoices newest first"]);
    expect(update.write).toEqual([]);
  });

  it("to keep the person's sentence under keep, and be current afterwards", () => {
    const { update, markdown } = write(edited(), changed(), { onConflict: "keep" });
    expect(titles(update.keep)).toEqual(["lists invoices newest first"]);
    expect(markdown).toContain("the newest invoice is on top.");
    expect(() => assertSpecDocCurrent(markdown, changed(), { page: "billing", path: "x" })).not.toThrow();
  });

  it("to still count as edited after keep, so a later change asks again", () => {
    const kept = write(edited(), changed(), { onConflict: "keep" }).markdown;
    const again = testsOf(source({ sortBody: 'await expect(page.getByTestId("row-2")).toBeVisible();' }));
    expect(titles(planSpecDocUpdate(compareSpecDoc(kept, again), {}).conflicts)).toEqual(["lists invoices newest first"]);
  });

  // The old sentences may plan a click the new policy forbids.
  it("to refuse keep when the test's policy changed, until the block names the new one", () => {
    const narrowed = testsOf(source({ exportPolicy: "readonly" }));
    const old = freshDoc().replace("press Export", "press Export twice");
    const refused = planSpecDocUpdate(compareSpecDoc(old, narrowed), { onConflict: "keep" });
    expect(refused.keep).toEqual([]);
    expect(refused.conflicts).toEqual([
      { title: "exports the invoices", reason: expect.stringContaining('from "safe-interaction" to "readonly"') },
    ]);

    const block = blockOf(old, "exports the invoices");
    const adapted = old.replace(
      block,
      block
        .replace("Policy: safe-interaction", "Policy: readonly")
        .replace("press Export twice", "look at the Export button")
        .replace("no message appears", "the button is missing; mutations: 0")
    );
    const { update, markdown } = write(adapted, narrowed, { onConflict: "keep" });
    expect(titles(update.keep)).toEqual(["exports the invoices"]);
    expect(() => assertSpecDocCurrent(markdown, narrowed, { page: "billing", path: "x" })).not.toThrow();
  });

  it("to be rewritten under rewrite", () => {
    const { markdown } = write(edited(), changed(), { onConflict: "rewrite" });
    expect(markdown).not.toContain("the newest invoice is on top.");
    expect(markdown).toContain("the newest invoice is first.");
  });
});

describe("tests that are added or deleted", () => {
  const EXTRA = `  // @qa-live-policy: readonly
  test("shows the total", async ({ page }) => {
    await expect(page.getByTestId("total")).toBeVisible();
  });
`;

  it("to add only the new test's block, after its scenario's blocks", () => {
    // The comment above `Read when` names the tests the line was written for, so it changes too.
    const fromReadWhen = (text: string) => text.slice(text.indexOf("Read when:"));
    const before = freshDoc();
    const { update, markdown } = write(before, testsOf(source({ extra: EXTRA })));
    expect(titles(update.write)).toEqual(["shows the total"]);
    expect(fromReadWhen(markdown).startsWith(fromReadWhen(before).trimEnd())).toBe(true);
    expect(markdown.indexOf("### ACTIVE — shows the total")).toBeGreaterThan(markdown.indexOf("### ACTIVE — exports the invoices"));
  });

  it("to drop the block of a deleted test and report its title", () => {
    const full = write(null, testsOf(source({ extra: EXTRA }))).markdown;
    const { update, markdown } = write(full, testsOf(source()));
    expect(titles(update.remove)).toEqual(["shows the total"]);
    expect(markdown).not.toContain("shows the total");
    expect(markdown.trimEnd()).toBe(freshDoc().trimEnd());
  });

  it("to ask before dropping a deleted test's block that a person edited", () => {
    const full = write(null, testsOf(source({ extra: EXTRA }))).markdown.replace("Then: t\n", "Then: the total is 3\n");
    const update = planSpecDocUpdate(compareSpecDoc(full, testsOf(source())), {});
    expect(titles(update.conflicts)).toEqual(["shows the total"]);
    expect(update.remove).toEqual([]);
  });

  it("to refuse to judge while a deleted test still has a block", () => {
    const full = write(null, testsOf(source({ extra: EXTRA }))).markdown;
    expect(() => assertSpecDocCurrent(full, testsOf(source()), { page: "billing", path: "x" })).toThrow(/shows the total/);
  });
});

describe("a document a person broke", () => {
  const refuse = (markdown: string) => () => assertSpecDocCurrent(markdown, testsOf(source()), { page: "billing", path: "x" });

  // The policy decides what the agent may do on staging, so only the test's
  // own annotation may set it.
  it("to be refused when its policy differs from the test's annotation", () => {
    expect(refuse(freshDoc().replace("Policy: readonly", "Policy: safe-interaction"))).toThrow(/@qa-live-policy.*readonly|readonly.*@qa-live-policy/s);
  });

  it.each(["Given", "When", "Then", "Never"])("to be refused when a block loses its %s line", name => {
    const doc = freshDoc();
    const block = blockOf(doc, "exports the invoices");
    const broken = block.split("\n").filter(line => !line.startsWith(`${name}:`)).join("\n");
    expect(refuse(doc.replace(block, broken))).toThrow(new RegExp(`exports the invoices.*${name}`, "is"));
  });

  it("to be refused when a readonly block no longer says that it writes nothing", () => {
    expect(refuse(freshDoc().replace(" mutations: 0", ""))).toThrow(/lists invoices newest first.*mutations: 0/s);
  });

  it("to be refused when a block's title no longer names its test", () => {
    expect(refuse(freshDoc().replace("### ACTIVE — exports the invoices", "### ACTIVE — exports everything"))).toThrow(/exports the invoices/);
  });

  it("to be refused when a block appears twice", () => {
    const doc = freshDoc();
    expect(refuse(`${doc}\n${blockOf(doc, "exports the invoices")}`)).toThrow(/twice/);
  });

  it("to be refused when a block lost the comment that ties it to its test", () => {
    expect(refuse(freshDoc().replace(/<!-- qa-spec .*? -->\n/, ""))).toThrow(/qa-spec/);
  });
});

describe("a block the agent failed to write", () => {
  it("to be judged as it stands but written again on the next run", () => {
    const tests = testsOf(source());
    const update = planSpecDocUpdate(compareSpecDoc(null, tests), {});
    const written = new Map(tests.map((test, index) => [test.checkId, { body: "Given: a\nWhen: b\nThen: c\nNever: d; mutations: 0", placeholder: index === 0 }]));
    const [{ markdown }] = apply(null, tests, update, written);
    expect(() => assertSpecDocCurrent(markdown, tests, { page: "billing", path: "x" })).not.toThrow();
    expect(titles(planSpecDocUpdate(compareSpecDoc(markdown, tests), {}).write)).toEqual(["lists invoices newest first"]);
    expect(unwrittenCheckIds(only(markdown))).toEqual([tests[0].checkId]);
    expect(unwrittenCheckIds(only(markdown.replace("Given: a", "Given: the billing page is open")))).toEqual([]);
  });
});

describe("--force", () => {
  it("to rewrite every untouched block and still ask about an edited one", () => {
    const edited = freshDoc().replace("the newest invoice is first.", "the newest invoice is on top.");
    const update = planSpecDocUpdate(compareSpecDoc(edited, testsOf(source())), { force: true });
    expect(titles(update.write)).toEqual(["exports the invoices"]);
    expect(titles(update.conflicts)).toEqual(["lists invoices newest first"]);
    expect(titles(planSpecDocUpdate(compareSpecDoc(freshDoc(), testsOf(source())), { force: true }).write)).toEqual([
      "lists invoices newest first",
      "exports the invoices",
    ]);
  });
});

describe("the copy an agent reads", () => {
  it("to carry the sentences without the bookkeeping comments", () => {
    const copy = renderRunCopy(only(freshDoc()));
    expect(copy).toContain("When: read the invoice dates\nThen: the newest invoice is first. mutations: 0\n");
    expect(copy).not.toContain("<!-- qa-spec");
    expect(copy).not.toContain("sha256:");
  });
});

describe("a check identity", () => {
  it("to keep same-titled tests of two scenarios apart", () => {
    const second = source().replace("@qa-scenario: ACTIVE", "@qa-scenario: FREE");
    const tests = currentDocTests(
      { scenarios: [parseSpecFile("a.spec.ts", source()), parseSpecFile("b.spec.ts", second)] },
      { "a.spec.ts": source(), "b.spec.ts": second }
    );
    const { files, markdown } = write(null, tests);
    expect(new Set(tests.map(test => test.checkId)).size).toBe(4);
    expect(markdown).toContain("### ACTIVE — exports the invoices");
    expect(markdown).toContain("### FREE — exports the invoices");
    expect(planSpecDocUpdate(compareSpecDocs(files, tests), {}).write).toEqual([]);
  });

  it("to change the policy fingerprint when the annotation changes", () => {
    const update = write(freshDoc(), testsOf(source({ exportPolicy: "safe-interaction-no-confirm" }))).update;
    expect(titles(update.write)).toEqual(["exports the invoices"]);
  });
});
