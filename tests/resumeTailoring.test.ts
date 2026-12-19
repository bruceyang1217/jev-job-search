/**
 * Tailored resumes from the posting to the upload: written per job, validated, versioned, attached
 * only to their own job, and sent only with the person's approval in REVIEW mode. The writer is a
 * fake that answers per job; the PDFs are printed by a real headless Chrome where one is installed.
 * Everything is written to temporary folders. The profile is made up from the example one.
 */
import { createServer, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as netServer, type AddressInfo } from "node:net";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/answers/resolve.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/answers/resolve.js")>();
  return { ...real, runWriter: vi.fn() };
});

import { runWriter } from "../src/answers/resolve.js";
import { BROWSER, childEnv, PATHS } from "../src/config.js";
import { documentsFor, draftWith, setDocumentPolicy, tailorJob, Tailored, TailoringRefused } from "../src/documents/tailor.js";
import { printPdf, resumeHtml } from "../src/documents/render.js";
import { foldText, pdfText, sha256 } from "../src/documents/pdfText.js";
import { unsupportedEntries, unsupportedTools, validateResume } from "../src/documents/validate.js";
import { decide, decisionFor, folderFor, readMetadata } from "../src/documents/versions.js";
import { REVIEW_REQUIRED, resumeUploadProblem } from "../src/documents/guard.js";
import { resolveMode, setMode, submitGate } from "../src/run/mode.js";
import { pickJobs, prepareResume } from "../src/run/pipeline.js";
import { outcomeOf } from "../src/run/outcome.js";
import { blockedReport } from "../src/browser/report.js";
import { mapForm } from "../src/forms/mapForm.js";
import { ProfileSchema, type Profile } from "../src/profile/schema.js";
import type { QueueEntry } from "../src/jobs/queue.js";
import type { Job } from "../src/jobs/normalize.js";
import { Page, sleep, type Target } from "../src/browser/cdp.js";
import { dump, goto } from "../src/browser/session.js";
import { uploadFile } from "../src/browser/fill.js";
import { verifyIntended } from "../src/browser/submit.js";
import type { JevClient } from "../src/jev/client.js";
import { buildResumeReview } from "../src/report/resumes.js";
import { reviewResume } from "../src/report/server.js";

const hasChrome = existsSync(BROWSER.chromePath);
const tmp = mkdtempSync(path.join(tmpdir(), "jev-tailor-"));
const paths = PATHS as unknown as Record<string, string>;
const saved = { documents: paths.documents, approvals: paths.approvals, queue: paths.queue, plans: paths.plans };
paths.documents = path.join(tmp, "documents", "tailored");
paths.approvals = path.join(tmp, "approvals.json");
paths.queue = path.join(tmp, "queue.json");
paths.plans = path.join(tmp, "plans.json");
afterAll(() => {
  Object.assign(paths, saved);
  rmSync(tmp, { recursive: true, force: true });
});

// A made-up candidate: a master's student in ECE with a machine learning focus.
const master = path.join(tmp, "master-resume.pdf");
const example = JSON.parse(readFileSync(new URL("../data/profile.example.json", import.meta.url), "utf8")) as Record<string, unknown>;
const profile: Profile = ProfileSchema.parse({
  ...example,
  summary: "MS student in Electrical and Computer Engineering with a machine learning concentration. Python, PyTorch, OpenCV, C++, ROS.",
  resume: { path: master, filename: "master-resume.pdf" },
  education: [{ school: "Example University", degree: "Master of Science", field: "Electrical and Computer Engineering", minor: "Machine Learning", startMonth: 9, startYear: 2025, gradMonth: 5, gradYear: 2027, status: "in_progress" }],
  experience: [
    { company: "Example Robotics", title: "Machine Learning Intern", location: "Boston, MA", start: "2026-05", end: "2026-08", current: false, bullets: ["Cut detector inference time by 40% with PyTorch and TensorRT on the robot's GPU.", "Labeled and cleaned 12,000 images for the perception team.", "Wrote the evaluation scripts the team ran on every model."] },
    { company: "Example Corp", title: "Software Engineer Intern", location: "Vancouver, BC", start: "2025-05", end: "2025-08", current: false, bullets: ["Built a React dashboard used by the support team.", "Moved a Node.js service to Docker."] },
  ],
  projects: [
    { name: "Lane Detector", role: "Author", start: "2025-09", end: "2025-12", link: "https://example.com/lanes", bullets: ["Trained a lane detector in PyTorch with OpenCV preprocessing.", "Reached 0.82 mAP on the held-out set."] },
    { name: "Arm Controller", role: "Author", start: "2026-01", end: "present", link: "https://example.com/arm", bullets: ["Wrote a ROS node in C++ that plans arm motions."] },
  ],
  skills: { languages: ["Python", "C++", "TypeScript"], frameworks: ["PyTorch", "OpenCV", "ROS", "TensorRT", "React", "Node.js"], tools: ["Git", "Docker"] },
  facts: ["Example University MS in Electrical and Computer Engineering, machine learning concentration."],
});

const job = (id: string, title: string, description: string, company = "Acme Vision"): QueueEntry =>
  ({
    job: { id, source: "test", company, title, url: `https://boards.example.com/${id}`, ats: "greenhouse", locations: ["Boston, MA"], postedAt: null, terms: [], sponsorship: "unknown", degrees: [], category: null, description },
    fit: { score: 0.8, decision: "apply", skipReason: null, reasons: [], components: {}, locationTier: "us", answers: {} },
    preFilterReason: null,
    status: "queued",
    statusReason: null,
    attempts: 0,
    discoveredAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
    appliedAt: null,
    notes: null,
    waitingFor: null,
    answers: [],
    replies: [],
    response: null,
  }) as QueueEntry;

const ML = job("ml1", "Computer Vision Engineer", "Required: Python, PyTorch, computer vision, model deployment. Preferred: TensorRT, ROS.");
const SWE = job("swe1", "Software Engineer, New Grad", "Required: TypeScript, React, Node.js, Docker. Preferred: experience shipping web products.", "Acme Web");

/** The fake writer's draft for a job: the same facts, ordered and worded for the posting. */
const draftFor = (jobId: string): Tailored => {
  const ml = jobId.startsWith("ml");
  return Tailored.parse({
    requirements: ml ? { required: ["Python", "PyTorch", "computer vision"], preferred: ["TensorRT", "ROS"] } : { required: ["TypeScript", "React", "Node.js"], preferred: ["shipping web products"] },
    headline: ml ? "Machine Learning Engineer" : "Software Engineer",
    summary: ml ? "MS student in Electrical and Computer Engineering with a machine learning concentration, building perception models in PyTorch and OpenCV." : "MS student in Electrical and Computer Engineering who has built React dashboards and Node.js services.",
    skills: ml ? ["PyTorch", "Python", "OpenCV", "TensorRT", "ROS", "C++", "Docker"] : ["TypeScript", "React", "Node.js", "Docker", "Python", "Git"],
    experience: ml
      ? [{ company: "Example Robotics", title: "Machine Learning Intern", bullets: ["Cut detector inference time by 40% with PyTorch and TensorRT on the robot's GPU.", "Wrote the evaluation scripts the team ran on every model."] }, { company: "Example Corp", title: "Software Engineer Intern", bullets: ["Moved a Node.js service to Docker."] }]
      : [{ company: "Example Corp", title: "Software Engineer Intern", bullets: ["Built a React dashboard used by the support team.", "Moved a Node.js service to Docker."] }, { company: "Example Robotics", title: "Machine Learning Intern", bullets: ["Wrote the evaluation scripts the team ran on every model."] }],
    projects: ml ? [{ name: "Lane Detector", bullets: ["Trained a lane detector in PyTorch with OpenCV preprocessing.", "Reached 0.82 mAP on the held-out set."] }] : [{ name: "Arm Controller", bullets: ["Wrote a ROS node in C++ that plans arm motions."] }],
    keywordsCovered: ml ? ["Python", "PyTorch", "TensorRT", "ROS"] : ["TypeScript", "React", "Node.js", "Docker"],
    keywordsMissing: ml ? ["model deployment at scale"] : [],
  });
};

let writerDraft: (jobId: string) => unknown = (id) => draftFor(id);
const useWriter = () => vi.mocked(runWriter).mockImplementation(async (_p, _s, meta) => JSON.stringify(writerDraft(meta.jobId)));

beforeAll(() => {
  mkdirSync(path.dirname(master), { recursive: true });
  writeFileSync(master, "%PDF-1.4\n% the candidate's own master resume, made up for the test\n%%EOF\n");
  writeFileSync(PATHS.queue, JSON.stringify({ version: 1, generatedAt: "2026-11-30T00:00:00.000Z", entries: [ML, SWE] }));
});
beforeEach(() => {
  writerDraft = (id) => draftFor(id);
  useWriter();
  setDocumentPolicy({ resume: true, cover: false });
  setMode("REVIEW");
  delete process.env.CHROME_PATH;
  rmSync(PATHS.approvals, { force: true });
});

describe("the writer's reply is held to the shape asked for", () => {
  it("sends a reply that is not JSON back with the error, and takes the next good one", async () => {
    const replies = ["Sure! Here is your resume.", '{"headline": "x"}', JSON.stringify(draftFor("ml1"))];
    const asked: string[] = [];
    const t = await draftWith(async (p) => (asked.push(p), replies.shift() ?? ""), "write it");
    expect(t.headline).toBe("Machine Learning Engineer");
    expect(asked).toHaveLength(3);
    expect(asked[1]).toMatch(/could not be used: the writer did not return JSON/);
    expect(asked[2]).toMatch(/not in the expected shape/);
  });
  it("gives up after the retries with REVIEW_REQUIRED-able error, never a guess", async () => {
    await expect(draftWith(async () => "no", "write it")).rejects.toBeInstanceOf(TailoringRefused);
  });
});

describe("the validator's fact checks", () => {
  it("catches a tool in any case and a changed title or invented employer", () => {
    const t = draftFor("ml1");
    t.experience[0]!.bullets.push("Deployed models on kubernetes with jax.");
    t.experience[0]!.title = "Senior Machine Learning Engineer";
    t.experience.push({ company: "Globex", title: "Engineer", bullets: ["Did things."] });
    expect(unsupportedTools(t, profile)).toEqual(expect.arrayContaining(["jax", "kubernetes"]));
    const entries = unsupportedEntries(t, profile);
    expect(entries.some((e) => /title "Senior Machine Learning Engineer"/.test(e))).toBe(true);
    expect(entries.some((e) => /employer "Globex"/.test(e))).toBe(true);
  });
  it("detects a PDF that was not written or is not whole (4)", () => {
    const base = { profile, entry: ML, tailored: draftFor("ml1"), pdfPath: path.join(PATHS.documents, "Acme_ml1", "resume.pdf"), posting: "Acme Vision Computer Vision Engineer" };
    const none = validateResume({ ...base, pdf: null });
    expect(none.ok).toBe(false);
    expect(none.checks.find((c) => c.id === "pdf.generated")).toMatchObject({ ok: false, detail: "the PDF was not written" });
    const cut = validateResume({ ...base, pdf: Buffer.from("%PDF-1.7\nhalf a file") });
    expect(cut.checks.find((c) => c.id === "pdf.generated")?.ok).toBe(false);
    expect(cut.checks.find((c) => c.id === "pdf.text")?.ok).toBe(false);
  });
});

describe.skipIf(!hasChrome)("tailored resumes, printed and validated", () => {
  it("writes a different, validated resume for each posting, in its own versioned folder (1)", async () => {
    const a = await tailorJob(profile, ML, { cover: false, fresh: true });
    const b = await tailorJob(profile, SWE, { cover: false, fresh: true });
    expect(a.dir).not.toBe(b.dir);
    expect(path.basename(a.dir)).toBe("Acme_Vision_Computer_Vision_Engineer_ml1");
    for (const d of [a, b]) for (const f of ["resume.pdf", "resume.md", "jd.txt", "validation.json", "metadata.json"]) expect(existsSync(path.join(d.dir, f))).toBe(true);
    expect(sha256(a.resume)).not.toBe(sha256(b.resume));
    const ta = pdfText(readFileSync(a.resume)).text;
    const tb = pdfText(readFileSync(b.resume)).text;
    // The posting decides what leads: vision work for one, web work for the other.
    expect(ta.indexOf("PyTorch")).toBeLessThan(ta.indexOf("Docker"));
    expect(tb.indexOf("TypeScript")).toBeLessThan(tb.indexOf("PyTorch") < 0 ? Infinity : tb.indexOf("PyTorch"));
    expect(ta).toMatch(/Lane Detector/);
    expect(tb).not.toMatch(/Lane Detector/);
    const meta = readMetadata(a.dir)!;
    expect(meta).toMatchObject({ company: "Acme Vision", title: "Computer Vision Engineer", jobId: "ml1", url: ML.job.url, validation: { ok: true, failures: [] }, pdfSha256: sha256(a.resume) });
    expect(meta.jdFingerprint).toMatch(/^[0-9a-f]{24}$/);
    expect(meta.sourceFingerprint).toMatch(/^[0-9a-f]{24}$/);
    expect(meta.requirements.required).toContain("PyTorch");
    expect(readFileSync(path.join(a.dir, "jd.txt"), "utf8")).toMatch(/Required: Python, PyTorch/);
    const report = JSON.parse(readFileSync(path.join(a.dir, "validation.json"), "utf8")) as { ok: boolean; checks: { id: string; ok: boolean }[] };
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.id)).toEqual(expect.arrayContaining(["facts.claims", "facts.tools", "facts.entries", "pdf.generated", "pdf.text", "identity", "sections", "layout.pages", "layout.clipped", "job.match"]));
  }, 120_000);

  it("is reused while nothing changed, and written again when the posting or the master resume changes", async () => {
    const first = await tailorJob(profile, ML, { cover: false });
    const firstSource = readMetadata(first.dir)!.sourceFingerprint;
    const again = await tailorJob(profile, ML, { cover: false });
    expect(again.reused).toBe(true);
    const changed = { ...ML, job: { ...ML.job, description: `${ML.job.description} Also: CUDA.` } };
    expect(documentsFor("ml1", profile, changed)).toBeNull();
    const before = readFileSync(master);
    writeFileSync(master, Buffer.concat([before, Buffer.from("% edited\n")]));
    expect(documentsFor("ml1", profile, ML)).toBeNull();
    const fresh = await tailorJob(profile, ML, { cover: false });
    expect(fresh.reused).toBe(false);
    expect(readMetadata(fresh.dir)!.sourceFingerprint).not.toBe(firstSource);
  }, 120_000);

  it("refuses a resume that claims an achievement the profile does not hold (2)", async () => {
    writerDraft = (id) => {
      const t = draftFor(id);
      t.experience[0]!.bullets[0] = "Improved detector accuracy by 37% across 9 robot fleets with Kubernetes.";
      return t;
    };
    useWriter();
    const err = await tailorJob(profile, ML, { cover: false, fresh: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TailoringRefused);
    const report = (err as TailoringRefused).report!;
    expect(report.ok).toBe(false);
    expect(report.unsupported).toEqual(expect.arrayContaining(["37%", "Kubernetes"]));
    expect(report.checks.find((c) => c.id === "facts.claims")?.ok).toBe(false);
    // The refused one is on disk for the person to read, and is never offered for use.
    expect(readMetadata(folderFor("ml1")!)!.validation.ok).toBe(false);
    expect(documentsFor("ml1", profile, ML)).toBeNull();
  }, 120_000);

  it("keeps the applicant's own name, contact, education and dates, and never touches the master resume (3)", async () => {
    const masterSha = sha256(master);
    const d = await tailorJob(profile, ML, { cover: false, fresh: true });
    const text = pdfText(readFileSync(d.resume)).text;
    for (const s of [`${profile.name.first} ${profile.name.last}`, profile.email, "Example University", "Master of Science", "May 2026 - Aug 2026", "Expected May 2027"]) expect(foldText(text)).toContain(foldText(s));
    expect(sha256(master)).toBe(masterSha);
    // The same file printed for a draft that renamed the title fails identity and facts.
    const t = { ...d.tailored, experience: d.tailored.experience.map((e, i) => (i === 0 ? { ...e, title: "Lead ML Engineer" } : e)) };
    const r = validateResume({ profile, entry: ML, tailored: t, pdf: readFileSync(d.resume), pdfPath: d.resume, posting: "Acme" });
    expect(r.checks.find((c) => c.id === "facts.entries")?.ok).toBe(false);
  }, 120_000);

  it("stops at a PDF that failed to print, a page overflow, and clipped lines (4)", async () => {
    process.env.CHROME_PATH = path.join(tmp, "no-such-chrome");
    const err = await tailorJob(profile, ML, { cover: false, fresh: true }).catch((e: unknown) => e);
    delete process.env.CHROME_PATH;
    expect(err).toBeInstanceOf(TailoringRefused);
    expect((err as TailoringRefused).report!.checks[0]).toMatchObject({ id: "pdf.print", ok: false });
    expect(documentsFor("ml1", profile, ML)).toBeNull();

    // Two pages: too long.
    const long = { ...draftFor("ml1"), projects: Array.from({ length: 30 }, () => ({ name: "Lane Detector", bullets: ["Trained a lane detector in PyTorch with OpenCV preprocessing."] })) };
    const two = path.join(tmp, "Long_ml1", "resume.pdf");
    mkdirSync(path.dirname(two), { recursive: true });
    await printPdf(resumeHtml(profile, long), two);
    const over = validateResume({ profile, entry: ML, tailored: long, pdf: readFileSync(two), pdfPath: two, posting: "" });
    expect(over.checks.find((c) => c.id === "layout.pages")?.ok).toBe(false);

    // A line the draft has and the PDF does not: clipped or lost.
    const printed = await tailorJob(profile, ML, { cover: false, fresh: true });
    const more = { ...printed.tailored, experience: printed.tailored.experience.map((e, i) => (i === 1 ? { ...e, bullets: [...e.bullets, "Built a React dashboard used by the support team."] } : e)) };
    const clipped = validateResume({ profile, entry: ML, tailored: more, pdf: readFileSync(printed.resume), pdfPath: printed.resume, posting: "" });
    expect(clipped.checks.find((c) => c.id === "layout.clipped")).toMatchObject({ ok: false });
  }, 180_000);

  it("never attaches another job's resume, a changed file, or the master in a tailored run (5)", async () => {
    const a = await tailorJob(profile, ML, { cover: false });
    const b = await tailorJob(profile, SWE, { cover: false });
    expect(resumeUploadProblem("ml1", a.resume, { tailored: true, master })).toBeNull();
    expect(resumeUploadProblem("ml1", b.resume, { tailored: true, master })).toMatch(/belongs to another job/);
    expect(resumeUploadProblem("ml1", master, { tailored: true, master })).toMatch(/master resume/);
    const gate = submitGate("ml1", { fields: [{ key: "resume_upload", action: "upload", value: b.resume }] }, { mode: "AUTO", master });
    expect(gate).toMatchObject({ ok: false });
    expect(!gate.ok && gate.reason).toMatch(/^REVIEW_REQUIRED: .*another job/);
    // A file swapped on disk after it was validated is not the one that passed.
    const copy = path.join(tmp, "swe-copy.pdf");
    copyFileSync(b.resume, copy);
    copyFileSync(a.resume, b.resume);
    expect(resumeUploadProblem("swe1", b.resume, { tailored: true, master })).toMatch(/changed on disk/);
    copyFileSync(copy, b.resume);
  }, 120_000);

  it("sends with the exact approved version, and a new version needs a new approval (7)", async () => {
    const d = await tailorJob(profile, ML, { cover: false });
    const plan = { fields: [{ key: "resume_upload", action: "upload", value: d.resume }] };
    decide("ml1", "approved", d.resume);
    const ok = submitGate("ml1", plan, { mode: "REVIEW", master });
    expect(ok).toEqual({ ok: true, resume: { path: d.resume, sha256: readMetadata(d.dir)!.pdfSha256 } });
    writerDraft = (id) => ({ ...draftFor(id), headline: "Perception Engineer" });
    useWriter();
    const v2 = await tailorJob(profile, ML, { cover: false, fresh: true });
    expect(sha256(v2.resume)).not.toBe(ok.ok && ok.resume?.sha256);
    expect(decisionFor("ml1", v2.resume)).toBeNull();
    expect(submitGate("ml1", plan, { mode: "REVIEW", master })).toMatchObject({ ok: false });
  }, 120_000);

  it("never sends a rejected resume, in any mode, and the dashboard decides only on the file it showed (9)", async () => {
    const d = await tailorJob(profile, ML, { cover: false });
    const plan = { fields: [{ key: "resume_upload", action: "upload", value: d.resume }] };
    expect(() => reviewResume({ id: "ml1", decision: "approved", sha: "0".repeat(64) })).toThrow(/changed since this page was loaded/);
    reviewResume({ id: "ml1", decision: "rejected", sha: sha256(d.resume) });
    for (const mode of ["REVIEW", "AUTO", "DRY_RUN"] as const) expect(submitGate("ml1", plan, { mode, master }).ok).toBe(false);
    expect(await prepareResume(profile, ML)).toMatch(/^REVIEW_REQUIRED: you rejected this resume/);
    const items = buildResumeReview(profile, [ML, SWE]);
    const item = items.find((x) => x.id === "ml1")!;
    expect(item.decision).toMatchObject({ decision: "rejected", current: true });
    expect(item.diff.some((x) => x.op === "add")).toBe(true);
    expect(item.keywords.covered).toContain("PyTorch");
    expect(item.validation.ok).toBe(true);
  }, 120_000);
});

describe("failed tailoring blocks the application (8)", () => {
  it("sets the job aside instead of falling back to the master resume", async () => {
    const failing = (async () => {
      throw new Error("the writer's API answered 401");
    }) as unknown as typeof tailorJob;
    expect(await prepareResume(profile, ML, failing)).toMatch(/^REVIEW_REQUIRED: the tailored resume could not be used: the writer's API answered 401/);
    // A form whose plan could not get a tailored resume is a job for the person, not a blocked site.
    const o = outcomeOf(blockedReport(ML.job, `${REVIEW_REQUIRED}: the tailored resume could not be used`), 5);
    expect(o).toMatchObject({ action: "needs_review", rememberSite: false });
    expect(o.reason).toMatch(/^REVIEW_REQUIRED/);
  });
  it("mapForm throws rather than plan the master resume when the writer fails", async () => {
    vi.mocked(runWriter).mockImplementation(async () => {
      throw new Error("the writer's API answered 500");
    });
    const entry = job("down1", "ML Engineer", "Python");
    writeFileSync(PATHS.queue, JSON.stringify({ version: 1, generatedAt: "2026-11-30T00:00:00.000Z", entries: [ML, SWE, entry] }));
    const fakeJev = { decide: async () => ({}), usage: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 } } as unknown as JevClient;
    const d = { url: "https://boards.example.com/down1", fields: [{ id: "f0", widget: "", selector: "#resume", kind: "file", name: "resume", label: "Resume/CV", hint: "", placeholder: "", required: true, value: "", options: [], accept: ".pdf", maxLength: null, autocomplete: "", buttonGroup: false, section: "" }], submitSelectors: [] };
    await expect(mapForm(fakeJev, profile, entry.job as unknown as Job, d as never)).rejects.toThrow(/REVIEW_REQUIRED/);
  });
});

describe("duplicate submissions and the never-automated boards (6)", () => {
  it("refuses a job already applied to, or clicked with no confirmation", () => {
    const applied = { ...ML, status: "applied" as const, appliedAt: "2026-11-01T00:00:00.000Z" };
    const unknown = { ...SWE, status: "submission_unknown" as const };
    const { picked, refused } = pickJobs([applied, unknown], ["ml1", "swe1"], { count: 2, dry: false });
    expect(picked).toEqual([]);
    expect(refused.map((r) => r.id)).toEqual(["ml1", "swe1"]);
    expect(refused[0]!.why).toMatch(/already applied/);
    expect(refused[1]!.why).toMatch(/Settle it first/);
    // With no ids, neither is taken.
    expect(pickJobs([applied, unknown], [], { count: 5, dry: false }).picked).toEqual([]);
  });
  it("never takes a LinkedIn Easy Apply or Indeed Apply job", () => {
    const li = job("li1", "ML Engineer", "x");
    li.job.url = "https://www.linkedin.com/jobs/view/1";
    const ind = job("in1", "ML Engineer", "x");
    ind.job.url = "https://www.indeed.com/viewjob?jk=1";
    expect(pickJobs([li, ind], [], { count: 5, dry: false }).picked).toEqual([]);
    const named = pickJobs([li, ind], ["li1", "in1"], { count: 5, dry: true });
    expect(named.picked).toEqual([]);
    expect(named.refused.every((r) => /authorized integration/.test(r.why))).toBe(true);
  });
});

describe("automation modes (9)", () => {
  it("defaults to REVIEW, maps --dry to DRY_RUN, and refuses AUTO while it is off", () => {
    const was = process.env.JEV_MODE;
    delete process.env.JEV_MODE;
    expect(resolveMode(undefined, false)).toBe("REVIEW");
    expect(resolveMode("REVIEW", true)).toBe("DRY_RUN");
    expect(() => resolveMode("AUTO", false, false)).toThrow(/AUTO mode is off/);
    expect(resolveMode("auto", false, true)).toBe("AUTO");
    process.env.JEV_MODE = "dry_run";
    expect(resolveMode(undefined, false)).toBe("DRY_RUN");
    expect(() => resolveMode("SEND_EVERYTHING", false)).toThrow(/no mode/);
    if (was === undefined) delete process.env.JEV_MODE;
    else process.env.JEV_MODE = was;
  });
  it("in REVIEW mode never clicks Submit for a resume the person has not approved", () => {
    setDocumentPolicy({ resume: false, cover: false });
    const plan = { fields: [{ key: "resume_upload", action: "upload", value: master }] };
    const gate = submitGate("plain1", plan, { mode: "REVIEW", master });
    expect(gate.ok).toBe(false);
    expect(!gate.ok && gate.reason).toMatch(/waits for your approval/);
    expect(submitGate("plain1", plan, { mode: "DRY_RUN", master }).ok).toBe(false);
    decide("plain1", "approved", master);
    expect(submitGate("plain1", plan, { mode: "REVIEW", master }).ok).toBe(true);
  });
});

/**
 * A permitted sample application, end to end, on a form served from this machine: the posting, the
 * tailored resume, its validation, the plan that attaches it, the real upload in a real Chrome, the
 * read-back, the REVIEW hold, the approval, and the file the form's server received. (10)
 */
describe.skipIf(!hasChrome)("a sample application from posting to upload, in a real browser (10)", () => {
  let chrome: ChildProcess;
  let server: Server;
  let port = 0;
  let origin = "";
  const chromeProfile = mkdtempSync(path.join(tmpdir(), "jev-e2e-chrome-"));
  const received: Buffer[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          received.push(Buffer.concat(chunks));
          res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><h1>Thank you for applying</h1><p>We received your application.</p>");
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><body><h1>Computer Vision Engineer at Acme Vision</h1>
        <form method="post" enctype="multipart/form-data" action="/apply">
          <label for="first">First name</label><input id="first" name="first" type="text" required>
          <label for="email">Email</label><input id="email" name="email" type="email" required>
          <label for="resume">Resume/CV</label><input id="resume" name="resume" type="file" accept=".pdf" required>
          <button type="submit">Submit application</button>
        </form></body></html>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    port = await new Promise<number>((resolve) => {
      const s = netServer();
      s.listen(0, "127.0.0.1", () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    chrome = spawn(BROWSER.chromePath, ["--headless=new", `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${chromeProfile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore", env: childEnv() });
    for (let i = 0; i < 240; i++) {
      if (await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false)) return;
      await sleep(250);
    }
    throw new Error("headless Chrome did not start");
  }, 90_000);

  afterAll(async () => {
    chrome?.kill();
    await new Promise<void>((r) => server.close(() => r()));
    await sleep(300);
    rmSync(chromeProfile, { recursive: true, force: true });
  });

  it("attaches the job's own validated resume, holds for approval, and the server gets that exact file", async () => {
    const entry = { ...ML, job: { ...ML.job, id: "e2e1", url: `${origin}/` } };
    writeFileSync(PATHS.queue, JSON.stringify({ version: 1, generatedAt: "2026-11-30T00:00:00.000Z", entries: [entry, SWE] }));
    // Posting -> tailored resume -> validation -> PDF.
    expect(await prepareResume(profile, entry)).toBeNull();
    const docs = documentsFor("e2e1", profile, entry)!;
    expect(docs).not.toBeNull();
    const meta = readMetadata(docs.dir)!;
    expect(meta.validation.ok).toBe(true);

    const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json()) as Target;
    const page = await Page.attach(target);
    await goto(page, origin);
    const d = await dump(page);
    const fakeJev = {
      usage: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
      decide: async (_s: unknown, questions: Record<string, unknown>) =>
        Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "choice", choice: d.fields.find((f) => f.id === id)?.label.match(/first/i) ? "first_name" : "leave_blank", probabilities: {}, confidence: 0.99 }])),
    } as unknown as JevClient;
    // The plan attaches this job's resume and nothing else.
    const plan = await mapForm(fakeJev, profile, entry.job as unknown as Job, d);
    expect(plan.uploads).toEqual([{ selector: expect.any(String), path: docs.resume }]);
    expect(plan.uploads[0]!.path).not.toBe(master);

    // The real upload, and the read-back that it is on the page.
    for (const f of plan.fills) await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(f.selector)}); el.value = ${JSON.stringify(f.value)}; el.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    expect(await uploadFile(page, plan.uploads[0]!.selector, plan.uploads[0]!.path)).toBeUndefined();
    expect(await verifyIntended(page, plan, [])).toEqual([]);

    // REVIEW mode: ready on the page, and still not sent until the person approves this exact file.
    const held = submitGate("e2e1", plan, { mode: "REVIEW", master });
    expect(held.ok).toBe(false);
    expect(received).toHaveLength(0);
    reviewResume({ id: "e2e1", decision: "approved", sha: meta.pdfSha256! });
    const gate = submitGate("e2e1", plan, { mode: "REVIEW", master });
    expect(gate).toEqual({ ok: true, resume: { path: docs.resume, sha256: meta.pdfSha256 } });

    // Sent to the sample form on this machine: the server holds the very bytes that were validated and approved.
    await page.evaluate("document.querySelector('form').requestSubmit()");
    for (let i = 0; i < 50 && !received.length; i++) await sleep(100);
    expect(received).toHaveLength(1);
    const pdf = readFileSync(docs.resume);
    expect(received[0]!.indexOf(pdf)).toBeGreaterThan(0);
    expect(sha256(pdf)).toBe(meta.pdfSha256);
    for (let i = 0; i < 30 && !(await page.evaluate<string>("document.body.innerText").catch(() => "")).includes("Thank you"); i++) await sleep(100);
    expect(await page.evaluate<string>("document.body.innerText")).toMatch(/Thank you for applying/);
    page.close();
  }, 120_000);
});
