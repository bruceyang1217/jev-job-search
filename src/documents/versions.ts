/**
 * Which tailored resume belongs to which job, and whether it may still be used. Each job's folder
 * under documents/tailored/ carries metadata.json: the job, the fingerprints of the posting and of
 * the profile and master resume it was written from, the writer, the validation result and the
 * SHA-256 of the PDF. A resume is reused only while all of that still holds; a changed posting or
 * profile means a new one. The person's approve or reject decisions live in data/approvals.json,
 * each tied to the exact file it was made on.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { PATHS } from "../config.js";
import type { QueueEntry } from "../jobs/queue.js";
import { hashOf } from "../util/cache.js";
import { withStore, writeAtomic } from "../util/store.js";
import { sha256 } from "./pdfText.js";

export const Metadata = z.object({
  version: z.literal(1).default(1),
  company: z.string(),
  title: z.string(),
  jobId: z.string(),
  url: z.string(),
  jdFingerprint: z.string(),
  sourceFingerprint: z.string(),
  generatedAt: z.string(),
  writer: z.string(),
  validation: z.object({ ok: z.boolean(), failures: z.array(z.string()) }),
  pdfSha256: z.string().nullable(),
  /** The JD analysis the writer gave: what the posting requires and prefers, and which of its words the resume carries or cannot. */
  keywords: z.object({ covered: z.array(z.string()), missing: z.array(z.string()) }).default({ covered: [], missing: [] }),
  requirements: z.object({ required: z.array(z.string()), preferred: z.array(z.string()) }).default({ required: [], preferred: [] }),
});
export type Metadata = z.infer<typeof Metadata>;

/** The posting as the resume was written for it. A changed description, title or link is another posting. */
export const jdFingerprint = (entry: Pick<QueueEntry, "job">): string => hashOf({ c: entry.job.company, t: entry.job.title, u: entry.job.url, d: (entry.job.description ?? "").replace(/\s+/g, " ").trim() });

/** The master resume's bytes, when it is on disk: editing it means the tailored ones are written again. */
export const masterFingerprint = (file: string | undefined): string => (file && existsSync(file) ? sha256(file).slice(0, 24) : "none");

/** The text of the posting, kept next to the resume so a person can see what it was written for. */
export const jdText = (entry: Pick<QueueEntry, "job">): string =>
  [`Company: ${entry.job.company}`, `Title: ${entry.job.title}`, `Job ID: ${entry.job.id}`, `URL: ${entry.job.url}`, `Locations: ${entry.job.locations.join("; ")}`, "", entry.job.description ?? "(no description was read for this posting)"].join("\n") + "\n";

/** The folder of a job's documents, found by the job id at the end of its name. Never another job's folder. */
export function folderFor(jobId: string, root: string = PATHS.documents): string | null {
  if (!existsSync(root)) return null;
  const name = readdirSync(root).find((n) => n.endsWith(`_${jobId}`) || n === jobId);
  return name ? path.join(root, name) : null;
}

export function readMetadata(dir: string): Metadata | null {
  const file = path.join(dir, "metadata.json");
  if (!existsSync(file)) return null;
  try {
    return Metadata.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** Every job folder with its metadata, newest first. */
export function allTailored(root: string = PATHS.documents): { dir: string; meta: Metadata }[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((n) => path.join(root, n))
    .map((dir) => ({ dir, meta: readMetadata(dir) }))
    .filter((x): x is { dir: string; meta: Metadata } => !!x.meta)
    .sort((a, b) => b.meta.generatedAt.localeCompare(a.meta.generatedAt));
}

export const Approval = z.object({ decision: z.enum(["approved", "rejected"]), sha256: z.string(), file: z.string(), at: z.string(), note: z.string().max(500).optional() });
export type Approval = z.infer<typeof Approval>;
const Approvals = z.record(z.string(), Approval);

export function loadApprovals(file = PATHS.approvals): Record<string, Approval> {
  if (!existsSync(file)) return {};
  const parsed = Approvals.safeParse(JSON.parse(readFileSync(file, "utf8")));
  // A file that cannot be read approves nothing.
  return parsed.success ? parsed.data : {};
}

/**
 * Records the person's decision on the file a job would be sent with. The file is named by its
 * hash: a resume written again later is a new file and needs its own decision.
 */
export function decide(jobId: string, decision: Approval["decision"], fileOnDisk: string, opts: { expectSha?: string; note?: string; file?: string } = {}): Approval {
  if (!existsSync(fileOnDisk)) throw new Error(`there is no file to ${decision === "approved" ? "approve" : "reject"} for ${jobId}`);
  const now = sha256(fileOnDisk);
  // The page may be old: a decision is taken only on the file the person was looking at.
  if (opts.expectSha && opts.expectSha !== now) throw new Error("the resume changed since this page was loaded. Nothing was changed. Reload the page.");
  const file = opts.file ?? PATHS.approvals;
  return withStore(() => {
    const all = loadApprovals(file);
    const a: Approval = { decision, sha256: now, file: fileOnDisk, at: new Date().toISOString(), ...(opts.note ? { note: opts.note } : {}) };
    all[jobId] = a;
    writeAtomic(file, JSON.stringify(all, null, 2) + "\n");
    return a;
  });
}

/** The decision that holds for this exact file, or null when the person has not decided on it. */
export function decisionFor(jobId: string, fileOnDisk: string, file = PATHS.approvals): Approval | null {
  const a = loadApprovals(file)[jobId];
  if (!a || !existsSync(fileOnDisk)) return null;
  return a.sha256 === sha256(fileOnDisk) ? a : null;
}

/** True when the person rejected any version of this job's resume and has not approved a newer one. */
export const rejected = (jobId: string, file = PATHS.approvals): boolean => loadApprovals(file)[jobId]?.decision === "rejected";
