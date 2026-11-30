/**
 * The right resume in the right application. Before a plan attaches a tailored resume, and again
 * right before Submit is clicked, the file is checked to be this job's own: in this job's folder,
 * written for this job, passed by the validator, and byte for byte the file that passed. Another
 * job's resume, a file changed since it was checked, or the master resume in a run that wanted a
 * tailored one, holds the application.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { PATHS } from "../config.js";
import { sha256 } from "./pdfText.js";
import { folderFor, readMetadata } from "./versions.js";

/** The words that mark a job set aside because its resume needs the person: the queue status is needs_review, the reason starts with this. */
export const REVIEW_REQUIRED = "REVIEW_REQUIRED";

const inside = (file: string, dir: string) => {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/**
 * Why `file` must not be attached as the resume of job `jobId`, or null when it may. `tailored`
 * says whether the run wanted a tailored resume; `master` is the profile's own resume file.
 */
export function resumeUploadProblem(jobId: string, file: string, o: { tailored: boolean; master?: string | undefined; root?: string }): string | null {
  const root = o.root ?? PATHS.documents;
  if (!existsSync(file)) return `the resume to attach is not on disk: ${path.basename(file)}`;
  const isMaster = !!o.master && path.resolve(o.master) === path.resolve(file);
  if (!o.tailored) {
    if (isMaster) return null;
    return inside(file, root) ? "a plain run attaches the master resume, not a tailored one" : null;
  }
  if (isMaster) return "the run wanted a tailored resume and the master resume was about to be attached";
  if (!inside(file, root)) return `the resume to attach is not a tailored resume: ${path.basename(file)}`;
  const own = folderFor(jobId, root);
  if (!own || path.resolve(path.dirname(file)) !== path.resolve(own)) return `the resume to attach belongs to another job (${path.basename(path.dirname(file))})`;
  const meta = readMetadata(own);
  if (!meta) return "the tailored resume has no metadata.json";
  if (meta.jobId !== jobId) return `the tailored resume was written for job ${meta.jobId}`;
  if (!meta.validation.ok) return `the tailored resume did not pass validation: ${meta.validation.failures.slice(0, 2).join("; ")}`;
  if (!meta.pdfSha256 || sha256(file) !== meta.pdfSha256) return "the tailored resume changed on disk after it was validated";
  return null;
}
