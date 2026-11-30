/**
 * How far a run may go on its own.
 *
 *   DRY_RUN  writes and validates the resumes and rehearses the forms. Nothing is sent or recorded.
 *   REVIEW   the default. Writes, validates and fills, and clicks Submit only for a job whose
 *            resume the person approved, the exact file (by its SHA-256) that is attached.
 *   AUTO     sends a ready form without that approval. Off until AUTOMATION.autoEnabled is turned
 *            on, after the whole workflow has passed its tests.
 *
 * In every mode a rejected resume is never sent, the file attached must be the job's own, and the
 * site's own checks (a CAPTCHA, an emailed code) stay the person's to pass.
 */
import { AUTOMATION, PATHS } from "../config.js";
import { documentPolicy, documentsFor } from "../documents/tailor.js";
import { REVIEW_REQUIRED, resumeUploadProblem } from "../documents/guard.js";
import { sha256 } from "../documents/pdfText.js";
import { decisionFor } from "../documents/versions.js";
import { existsSync } from "node:fs";

export const MODES = ["DRY_RUN", "REVIEW", "AUTO"] as const;
export type Mode = (typeof MODES)[number];

let current: Mode = AUTOMATION.defaultMode;
export const currentMode = (): Mode => current;
export const setMode = (m: Mode) => {
  current = m;
};

/** The mode a command runs in: --dry is DRY_RUN; otherwise --mode, then JEV_MODE, then REVIEW. AUTO is refused while it is off. */
export function resolveMode(asked: string | undefined, dry: boolean, autoEnabled: boolean = AUTOMATION.autoEnabled): Mode {
  if (dry) return "DRY_RUN";
  const raw = (asked ?? process.env.JEV_MODE ?? "").trim().toUpperCase().replace(/-/g, "_");
  if (!raw) return AUTOMATION.defaultMode;
  const mode = (raw === "DRY" ? "DRY_RUN" : raw) as Mode;
  if (!MODES.includes(mode)) throw new Error(`no mode ${asked ?? process.env.JEV_MODE}. The modes are ${MODES.join(", ")}`);
  if (mode === "AUTO" && !autoEnabled) throw new Error("AUTO mode is off until the whole workflow has passed its tests (AUTOMATION.autoEnabled in src/config.ts). Use REVIEW: approve each resume in the dashboard or with `jev review <id> --approve`, then send");
  return mode;
}

export type PlanLike = { fields: { key?: string | null; action: string; value: string | null }[] };

/** The resume an application goes out with: the file its plan attaches, else the job's tailored resume, else the master resume. */
export function applicationResume(jobId: string, plan: PlanLike | null, master: string | undefined): string | null {
  const attached = plan?.fields.find((f) => f.key === "resume_upload" && f.action === "upload" && f.value)?.value;
  if (attached) return attached;
  if (documentPolicy().resume) return documentsFor(jobId)?.resume ?? null;
  return master && existsSync(master) ? master : null;
}

export type Gate = { ok: true; resume: { path: string; sha256: string } | null } | { ok: false; reason: string };

/**
 * Whether Submit may be clicked for this job now, in this mode. The reason, when not, starts with
 * REVIEW_REQUIRED so the job is listed for the person.
 */
export function submitGate(jobId: string, plan: PlanLike | null, o: { mode?: Mode; master?: string | undefined; approvalsFile?: string } = {}): Gate {
  const mode = o.mode ?? current;
  const file = o.approvalsFile ?? PATHS.approvals;
  const no = (why: string): Gate => ({ ok: false, reason: `${REVIEW_REQUIRED}: ${why}` });
  if (mode === "DRY_RUN") return no("a dry run never sends");
  const resume = applicationResume(jobId, plan, o.master);
  const tailored = documentPolicy().resume;
  if (tailored && !resume) return no("there is no validated tailored resume for this job");
  if (resume) {
    const problem = resumeUploadProblem(jobId, resume, { tailored, master: o.master });
    if (problem) return no(problem);
  }
  const decided = resume ? decisionFor(jobId, resume, file) : null;
  if (decided?.decision === "rejected") return no("you rejected this resume. It is never sent. Write a new one with: npx jev tailor " + jobId + " --fresh");
  if (mode === "REVIEW" && decided?.decision !== "approved") return no(`the resume for this job waits for your approval (dashboard, Resume review, or: npx jev review ${jobId} --approve), then send it with: npx jev apply ${jobId} --submit`);
  return { ok: true, resume: resume ? { path: resume, sha256: sha256(resume) } : null };
}
