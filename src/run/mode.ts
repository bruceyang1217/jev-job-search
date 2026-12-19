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
import { AUTOMATION, FORM, PATHS } from "../config.js";
import { documentPolicy, documentsFor } from "../documents/tailor.js";
import { REVIEW_REQUIRED, resumeUploadProblem } from "../documents/guard.js";
import { sha256 } from "../documents/pdfText.js";
import { decisionFor } from "../documents/versions.js";
import { isAgentBait, isConsentGap } from "../forms/mapForm.js";
import type { FieldsDump, FillPlan } from "../forms/fields.js";
import type { FillReport } from "../browser/report.js";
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

/**
 * Text patterns that appear on a real confirmation page: a thank-you, an application number, a
 * reference code, or a word the board uses to say the application landed. When none of these appear
 * after the Submit click the submission cannot be verified by text, only by the URL changing, and in
 * AUTO mode that is not enough to record the application as sent.
 */
export const CONFIRMATION_TEXT =
  /thank(?:\s+you(?:\s+for)?)?|\bapplication\s+(?:received|submitted|complete)\b|\bapplication\s+(?:number|#|reference|id)\b|\bcongratulations\b|\breference\s+(?:number|id|code)\b|\bsuccessfully\s+(?:applied|submitted)\b|\bhas\s+been\s+(?:received|submitted)\b|\byour\s+(?:application|candidacy)\s+(?:has\s+been|was|is)\b/i;

/**
 * Returns the reason a form must be held for the person before AUTO mode clicks Submit, or null
 * when all five checks pass.
 *
 *   1. Any fill action whose JEV confidence is below FORM.autoHoldConfidence.
 *   2. Any field (consent to recording, data sharing, marketing or SMS) the person must decide.
 *   3. Any field aimed at an AI agent that the person must answer.
 *   4. Any written answer that failed the claim check and was flagged needs_review.
 *
 * Hold 5 (URL-only confirmation with no thank-you text) is checked after the submit click and is
 * handled by the caller, not here.
 */
export function autoHold(plan: FillPlan, dump: FieldsDump, report: FillReport | null): string | null {
  const no = (why: string) => `${REVIEW_REQUIRED}: ${why}`;

  const lowConf = plan.fields.filter((f) => f.action === "fill" && f.confidence < FORM.autoHoldConfidence);
  if (lowConf.length) {
    const examples = lowConf
      .slice(0, 3)
      .map((f) => `"${f.label.slice(0, 40)}" (${f.confidence.toFixed(2)})`)
      .join("; ");
    return no(`${lowConf.length} field(s) have a JEV confidence below ${FORM.autoHoldConfidence}: ${examples}`);
  }

  const consentFields = dump.fields.filter((f) => isConsentGap(f));
  if (consentFields.length) {
    const names = consentFields
      .slice(0, 3)
      .map((f) => (f.section || f.label).slice(0, 60))
      .join("; ");
    return no(`consent to recording, data sharing or marketing is yours to give: ${names}`);
  }

  const baitFields = dump.fields.filter((f) => isAgentBait(f));
  if (baitFields.length) {
    const names = baitFields
      .slice(0, 3)
      .map((f) => f.label.slice(0, 60))
      .join("; ");
    return no(`question(s) aimed at AI agents are yours to answer: ${names}`);
  }

  const res = report?.resolution;
  if (res?.verdict === "needs_review" && /says something your profile does not/.test(res.reason)) {
    return no(res.reason.slice(0, 300));
  }

  return null;
}
