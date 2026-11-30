/**
 * The Resume review screen of the dashboard: every tailored resume with the job it was written for,
 * its fit score, the posting's keywords, the resume itself, what changed from the master version,
 * the validator's report, the PDF's hash, the application's status and the person's decision.
 * Pure over the files, so a test reads the same thing the page shows.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { PATHS } from "../config.js";
import type { QueueEntry } from "../jobs/queue.js";
import type { Profile } from "../profile/schema.js";
import { resumeMarkdown, type Tailored } from "../documents/tailor.js";
import type { Check } from "../documents/validate.js";
import { allTailored, loadApprovals, type Metadata } from "../documents/versions.js";

export type DiffLine = { op: "same" | "add" | "del"; text: string };

/** The master resume as the profile holds it, in the same Markdown form as a tailored one, to compare against. */
export function baselineMarkdown(profile: Profile): string {
  const base: Tailored = {
    headline: "",
    summary: profile.summary,
    skills: [...profile.skills.languages, ...profile.skills.frameworks, ...profile.skills.tools],
    experience: profile.experience.map((e) => ({ company: e.company, title: e.title, bullets: e.bullets })),
    projects: profile.projects.map((p) => ({ name: p.name, bullets: p.bullets })),
    keywordsCovered: [],
    keywordsMissing: [],
    requirements: { required: [], preferred: [] },
  };
  return resumeMarkdown(profile, base);
}

/** A line diff by longest common subsequence: what the tailored resume kept, added and dropped. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: "same", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: "del", text: a[i++]! });
    else out.push({ op: "add", text: b[j++]! });
  }
  while (i < n) out.push({ op: "del", text: a[i++]! });
  while (j < m) out.push({ op: "add", text: b[j++]! });
  return out.filter((d) => d.text.trim() || d.op === "same");
}

export type ResumeItem = {
  id: string;
  company: string;
  title: string;
  link: string;
  score: number | null;
  status: string;
  keywords: Metadata["keywords"];
  requirements: Metadata["requirements"];
  preview: string;
  diff: DiffLine[];
  validation: { ok: boolean; checks: Check[] };
  pdf: { sha256: string | null; generatedAt: string; writer: string; file: string };
  decision: { decision: "approved" | "rejected"; at: string; current: boolean } | null;
  used: QueueEntry["resumeUsed"];
};

export function buildResumeReview(profile: Profile | null, entries: QueueEntry[], o: { root?: string; approvals?: string } = {}): ResumeItem[] {
  const approvals = loadApprovals(o.approvals ?? PATHS.approvals);
  const base = profile ? baselineMarkdown(profile) : "";
  const byId = new Map(entries.map((e) => [e.job.id, e]));
  return allTailored(o.root ?? PATHS.documents).map(({ dir, meta }) => {
    const md = existsSync(path.join(dir, "resume.md")) ? readFileSync(path.join(dir, "resume.md"), "utf8") : "";
    let checks: Check[] = [];
    try {
      checks = (JSON.parse(readFileSync(path.join(dir, "validation.json"), "utf8")) as { checks: Check[] }).checks;
    } catch {
      checks = meta.validation.failures.map((f) => ({ id: f.split(":")[0] ?? "check", ok: false, detail: f }));
    }
    const a = approvals[meta.jobId];
    const e = byId.get(meta.jobId);
    return {
      id: meta.jobId,
      company: meta.company,
      title: meta.title,
      link: meta.url,
      score: e?.fit?.score ?? null,
      status: e ? `${e.status}${e.statusReason ? `: ${e.statusReason}` : ""}` : "not in the queue",
      keywords: meta.keywords,
      requirements: meta.requirements,
      preview: md,
      diff: base && md ? diffLines(base, md) : [],
      validation: { ok: meta.validation.ok, checks },
      pdf: { sha256: meta.pdfSha256, generatedAt: meta.generatedAt, writer: meta.writer, file: path.join(dir, "resume.pdf") },
      decision: a ? { decision: a.decision, at: a.at, current: a.sha256 === meta.pdfSha256 } : null,
      used: e?.resumeUsed ?? null,
    };
  });
}
