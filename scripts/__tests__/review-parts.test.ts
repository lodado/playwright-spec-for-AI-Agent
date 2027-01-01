import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildReviewPacket } from "../normalize-judge-review.mjs";
import { joinReviewParts, MAX_PART_CHARS, MAX_UNCITED_CHARS, planReviewParts } from "../review-parts.mjs";

/** A capture of one page; two of the same page have the same text. */
const capture = (path: string, length: number, page = path) => ({ path, status: "ok", text: `${page} `.padEnd(length, "x") });
const check = (checkId: string, ...evidenceRefs: string[]) => ({ checkId, item: checkId, result: "pass", evidenceRefs });
const pathsOf = (parts: Array<{ snapshots: Array<{ path: string }> }>) => parts.map(({ snapshots }) => snapshots.map(({ path }) => path));
const checksOf = (parts: Array<{ judgment: { checks: Array<{ checkId: string }> } }>) => parts.map(({ judgment }) => judgment.checks.map(({ checkId }) => checkId));

describe("planReviewParts", () => {
  const situation = { facts: [{ name: "plan", value: "Basic", quotes: ["Basic"], captures: ["account"] }], leftOut: [] };

  it("reviews a run in one piece when its captures fit, the account's first and the ones nobody cites last", () => {
    const judgment = { situation, checks: [check("a", "late"), check("b")] };
    const parts = planReviewParts(judgment, [capture("early", 50), capture("late", 50), capture("account", 50)]);

    expect(parts).toHaveLength(1);
    expect(parts[0].judgment).toBe(judgment);
    expect(pathsOf(parts)).toEqual([["account", "late", "early"]]);
  });

  it("gives a capture that an answer rests on whole, and cuts one that nobody cites", () => {
    const [long, aside] = [capture("long", 70_000), capture("aside", 20_000)];
    const [{ snapshots }] = planReviewParts({ checks: [check("a", "long")] }, [aside, long]);

    expect(snapshots).toEqual([long, { path: "aside", status: "truncated", text: aside.text.slice(0, MAX_UNCITED_CHARS) }]);
  });

  it("divides the checks when their captures do not fit, and shows the account once", () => {
    const judgment = { runId: "run-1", situation, checks: [check("a", "one"), check("b", "two"), check("c", "three")] };
    const parts = planReviewParts(judgment, [capture("account", 30_000), ...["one", "two", "three"].map(path => capture(path, 60_000))]);

    expect(checksOf(parts)).toEqual([["a"], ["b"], ["c"]]);
    expect(pathsOf(parts)).toEqual([["account", "one"], ["two"], ["three"]]);
    expect(parts.map(part => "situation" in part.judgment)).toEqual([true, false, false]);
    expect(parts.map(part => part.judgment.runId)).toEqual(["run-1", "run-1", "run-1"]);
  });

  it("looks at checks together that rest on the same page, and gives its text once", () => {
    const judgment = { checks: [check("a", "one"), check("b", "two"), check("c", "one-again")] };
    const parts = planReviewParts(judgment, [capture("one", 60_000, "page"), capture("two", 60_000), capture("one-again", 60_000, "page")]);

    expect(checksOf(parts)).toEqual([["a", "c"], ["b"]]);
    expect(parts[0].snapshots[1]).toEqual({ path: "one-again", status: "ok", sameAs: "one" });
    expect(buildReviewPacket({ page: "p", planSource: "judge-plan", planMarkdown: "", judgment: {}, ariaSnapshots: parts[0].snapshots }).text)
      .toContain("#### one-again\n- Same content as one\n");
  });

  describe("of captures that one prompt does not hold, although one claim rests on them", () => {
    const CUT = "truncated to what surrounds the quotes";
    /** A capture that shows one text, with so much before and after it. */
    const showing = (path: string, quote: string, before: number, after: number) => ({ path, status: "ok", text: `${"x".repeat(before)} ${quote} ${"y".repeat(after)}` });
    const quoting = (checkId: string, quote: string, ...refs: string[]) => ({ ...check(checkId, ...refs), detail: `It shows "${quote}".` });

    it("gives each an equal share, around what the check quotes, and says so", () => {
      const small = capture("small", 500);
      const [{ snapshots, warnings }, ...others] = planReviewParts(
        { checks: [quoting("a", "the badge", "one", "two", "small")] },
        [showing("one", "the badge", 50_000, 20_000), showing("two", "the badge", 0, 60_000), small],
      );

      expect(others).toEqual([]);
      expect(snapshots.map(({ path, status }) => [path, status])).toEqual([["one", CUT], ["two", CUT], ["small", "ok"]]);
      for (const { text } of snapshots.slice(0, 2)) {
        expect(text).toContain(" the badge ");
        expect(text!.length).toBeLessThanOrEqual(MAX_PART_CHARS / 3);
        expect(text!.length).toBeGreaterThan(MAX_PART_CHARS / 4);
      }
      expect(warnings).toEqual([expect.stringMatching(/only what surrounds the quotes: one, two$/)]);
    });

    it("gives the account's the same way, so that none of them is missing", () => {
      const facts = [{ name: "plan", value: "Basic", quotes: ["Basic plan"], captures: ["prices", "account"] }];
      const [{ snapshots, warnings }] = planReviewParts(
        { situation: { facts, leftOut: [] }, checks: [] },
        [showing("account", "Basic plan", 80_000, 10), showing("prices", "Basic plan", 10, 80_000)],
      );

      expect(snapshots.map(({ path, status }) => [path, status])).toEqual([["prices", CUT], ["account", CUT]]);
      for (const { text } of snapshots) expect(text).toContain(" Basic plan ");
      expect(warnings).toHaveLength(1);
    });

    it("gives passages that lie apart as such, and the beginning when it shows none of the quotes", () => {
      const apart = { path: "apart", status: "ok", text: `${"x".repeat(200_000)} the badge ${"y".repeat(200_000)} the price ${"z".repeat(200_000)}` };
      const both = { ...check("a", "apart"), detail: 'It shows "the badge" and "the price".' };
      const [{ snapshots: [{ text }] }] = planReviewParts({ checks: [both] }, [apart]);

      expect(text!.split("\n[…]\n").map(passage => /the badge|the price/.exec(passage)?.[0])).toEqual(["the badge", "the price"]);
      expect(text!.length).toBeLessThanOrEqual(MAX_PART_CHARS);

      const [{ snapshots: [silent] }] = planReviewParts({ checks: [quoting("a", "the button", "apart")] }, [apart]);
      expect(silent).toEqual({ path: "apart", status: CUT, text: apart.text.slice(0, MAX_PART_CHARS) });
    });

    it("gives two checks their own passages of one capture, also in one prompt", () => {
      const page = { path: "page", status: "ok", text: `the badge ${"x".repeat(150_000)} the price` };
      const asides = ["a1", "a2", "a3"].map(path => capture(path, 100));
      const names = asides.map(({ path }) => path);
      const parts = planReviewParts({ checks: [quoting("a", "the badge", "page", ...names), quoting("b", "the price", "page", ...names)] }, [page, ...asides]);

      expect(checksOf(parts)).toEqual([["a", "b"]]);
      const shown = parts[0].snapshots.filter(({ path }) => path === "page").map(({ text }) => text!);
      expect(shown).toHaveLength(2);
      expect(shown[0]).toContain("the badge");
      expect(shown[1]).toContain("the price");
    });

    it("calls two captures the same only when they are, and not when they read alike around the quote", () => {
      const captures = [showing("before", "the badge", 60_000, 70_000), showing("after", "the badge", 70_000, 60_000), showing("again", "the badge", 60_000, 70_000)];
      const [{ snapshots }] = planReviewParts({ checks: [quoting("a", "the badge", "before", "after", "again")] }, captures);

      expect(snapshots.map(({ path, sameAs }) => [path, sameAs])).toEqual([["before", undefined], ["after", undefined], ["again", "before"]]);
      expect(snapshots.slice(0, 2).every(({ text }) => text?.includes(" the badge "))).toBe(true);
    });
  });

  it("makes no prompt for captures that nobody cites, and lists only so many of them", () => {
    const many = Array.from({ length: 130 }, (_, index) => capture(`aside-${index}`, 2_000));
    const [{ snapshots }, ...others] = planReviewParts({ checks: [check("a")] }, many);

    expect(others).toEqual([]);
    expect(snapshots).toHaveLength(101);
    expect(snapshots.filter(({ status }) => status === "ok")).toHaveLength(MAX_PART_CHARS / 2_000);
    expect(snapshots.at(-1)).toEqual({ path: "(additional captures)", status: "omitted: 30 more that no check cites" });
  });

  it("passes on why a capture could not be read", () => {
    const unread = { path: "gone", status: "unreadable: ENOENT" };

    expect(planReviewParts({ checks: [check("a", "gone")] }, [unread])[0].snapshots).toEqual([unread]);
  });

  it("looks at every check once, with every capture it cites, in prompts that fit, and cuts only what one prompt does not hold", () => {
    // Captures of equal length are what makes two of them the same, or alike around the quote.
    const length = fc.oneof(fc.integer({ min: 0, max: 80_000 }), fc.constantFrom(0, 25_000, 50_000));
    const captures = fc.uniqueArray(
      fc.record({ path: fc.stringMatching(/^c[0-9]$/), before: length, after: length, page: fc.constantFrom("p", "q", "r") }),
      { selector: ({ path }) => path },
    );
    const cites = fc.array(fc.subarray(Array.from({ length: 10 }, (_, index) => `c${index}`), { maxLength: 4 }), { maxLength: 12 });

    fc.assert(fc.property(captures, cites, (files, refs) => {
      const all = files.map(({ path, before, after, page }) => ({ path, status: "ok", text: `${page.repeat(before)} the badge ${page.repeat(after)}` }));
      const checks = refs.map((paths, index) => ({ ...check(`chk${index}`, ...paths), detail: 'It shows "the badge".' }));
      const parts = planReviewParts({ checks }, all);
      const wholeOf = new Map(all.map(({ path, text }) => [path, text]));

      expect(checksOf(parts).flat().sort()).toEqual(checks.map(({ checkId }) => checkId).sort());
      for (const { judgment, snapshots } of parts) {
        /** One prompt can show a capture twice: a passage for one check, and all of it for another. */
        const textsAt = (wanted?: string) => snapshots.flatMap(({ path, text }) => (path === wanted && text ? [text] : []));
        const textsOf = ({ text, sameAs }: { text?: string; sameAs?: string }) => (text ? [text] : textsAt(sameAs));
        expect(snapshots.every(({ path, sameAs }) => !sameAs || wholeOf.get(path) === wholeOf.get(sameAs))).toBe(true);
        expect(snapshots.reduce((sum, { text = "" }) => sum + text.length, 0)).toBeLessThanOrEqual(MAX_PART_CHARS);
        for (const { evidenceRefs } of judgment.checks as Array<{ evidenceRefs: string[] }>) {
          const cited = all.filter(({ path }) => evidenceRefs.includes(path));
          const isTooLong = [...new Set(cited.map(({ text }) => text))].join("").length > MAX_PART_CHARS;
          for (const { path, text } of cited) {
            const shown = snapshots.filter(snapshot => snapshot.path === path).flatMap(textsOf);
            expect(shown.some(part => (isTooLong ? part.includes(" the badge ") : part === text))).toBe(true);
          }
        }
      }
    }), { numRuns: 1000, seed: 20270101 });
  });
});

describe("joinReviewParts", () => {
  const score = (verdict: string, detail = verdict, runWide = false) => ({ id: "cause-correct", question: "?", verdict, detail, affectedChecks: [], runWide, citations: [], unstable: false });
  const part = (overrides: Record<string, unknown> = {}) => ({
    overallReview: "approved", summary: "Fine.", doubts: [], outvoted: [], unchecked: [], recommendations: [], warnings: [], unstable: false, samples: 1,
    criteria: [score("pass")], packetSha256: "sha256:first", reviewedRunId: "run-1", reviewedJudgment: { status: "pass", checks: [{ checkId: "a" }] }, ...overrides,
  });
  const judgment = { checks: [{ checkId: "a" }, { checkId: "b" }] };

  it("leaves a review in one piece as it is", () => {
    const review = part();

    expect(joinReviewParts([review], judgment)).toBe(review);
  });

  it("keeps everything that any part found, and the worst score", () => {
    const joined = joinReviewParts([
      part({ unchecked: ["x"], criteria: [score("fail", "First.")], warnings: ["same"] }),
      part({ summary: "Two is wrong.", overallReview: "flagged", doubts: [{ item: "two" }], outvoted: ["two: NaN"], unstable: true, criteria: [score("concern")], warnings: ["same"], packetSha256: "sha256:second" }),
      part({ recommendations: [{ item: "three" }], criteria: [score("fail", "Third.", true)] }),
    ], judgment);

    expect(joined).toMatchObject({
      overallReview: "flagged",
      parts: 3,
      unstable: true,
      summary: "Part 1: Fine.\nPart 2: Two is wrong.\nPart 3: Fine.",
      doubts: [{ item: "two" }],
      outvoted: ["two: NaN"],
      unchecked: ["x"],
      recommendations: [{ item: "three" }],
      warnings: ["same"],
      packetSha256: "sha256:first",
      reviewedJudgment: { status: "pass", checks: judgment.checks },
    });
    expect(joined.criteria).toEqual([score("fail", "First. Third.", true)]);
  });

  it("approves a run only when every part does", () => {
    expect(joinReviewParts([part(), part()], judgment).overallReview).toBe("approved");
    expect(joinReviewParts([part(), part({ overallReview: "flagged" })], judgment).overallReview).toBe("flagged");
  });
});
