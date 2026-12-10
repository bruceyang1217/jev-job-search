import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { PATHS } from "../src/config.js";
import { loadReport, recordSubmission, saveReport, submissionOf, SUBMISSION_TEXT_CHARS, type FillReport } from "../src/browser/report.js";

const tmp = mkdtempSync(path.join(tmpdir(), "jev-submission-"));
const paths = PATHS as unknown as Record<string, string>;
const saved = paths.runs as string;
paths.runs = tmp;
afterAll(() => {
  paths.runs = saved;
  rmSync(tmp, { recursive: true, force: true });
});

const report = (jobId: string): FillReport => ({ jobId, company: "Acme", title: "SWE", ats: "greenhouse", url: "https://x", state: "filled", reason: null, fields: [], drafts: [], reviews: [], failed: [], leftBlank: [], missingRequired: [], ready: true, page: 1, earlier: [], hasNext: false, seconds: 1, jevCostUsd: 0 });

describe("the page after Submit, kept in the run report", () => {
  it("keeps the words of a confirmation with the verdict, the link and the time", () => {
    mkdirSync(tmp, { recursive: true });
    saveReport(report("j1"));
    recordSubmission("j1", { state: "submitted", confidence: 0.99, url: "https://jobs.example.com/a/application", pageText: "Thank you   for applying!\n\nYour application was submitted." });
    const s = loadReport("j1").submission;
    expect(s).toMatchObject({ state: "submitted", confidence: 0.99, pageText: "Thank you for applying! Your application was submitted." });
    expect(Date.parse(s?.at ?? "")).not.toBeNaN();
    expect(JSON.parse(readFileSync(path.join(tmp, "j1.report.json"), "utf8")).submission.pageText).toContain("Thank you");
  });
  it("cuts a long page, and drops a token from the link", () => {
    const s = submissionOf({ state: "other", confidence: 0.4, url: "https://x.example.com/confirm?token=abcdef123456&for=acme", pageText: "word ".repeat(5000) });
    expect(s.pageText.length).toBeLessThanOrEqual(SUBMISSION_TEXT_CHARS);
    expect(s.url).not.toContain("abcdef123456");
  });
  it("has nothing to add it to when the job has no report, and leaves the rest of the report alone", () => {
    expect(() => recordSubmission("nope", { state: "submitted", confidence: 1, url: "https://x", pageText: "ok" })).not.toThrow();
    saveReport({ ...report("j2"), reason: "kept" });
    recordSubmission("j2", { state: "submitted", confidence: 1, url: "https://x", pageText: "ok" });
    expect(loadReport("j2")).toMatchObject({ reason: "kept", ready: true, submission: { pageText: "ok" } });
    writeFileSync(path.join(tmp, "unused.txt"), "");
  });
});

import { settledByPerson } from "../src/browser/formRunner.js";

describe("a held field the person filled in", () => {
  it("is settled, so the writer is not asked about it, and an empty or unknown one is not", () => {
    const fields = [{ selector: "#a" }, { selector: "#b" }, { selector: "#c" }];
    const reviews = [{ selector: "#a" }, { selector: "#b" }, { selector: "#zzz" }];
    expect(settledByPerson(reviews, fields, ["No", "", "Yes"])).toEqual(["#a"]);
    expect(settledByPerson(reviews, fields, ["  ", "x", ""])).toEqual(["#b"]);
  });
});
