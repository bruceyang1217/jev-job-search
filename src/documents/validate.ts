/**
 * The ResumeValidator: what must hold before a tailored resume may be attached to an application.
 * Every check is in code, over the profile, the draft and the PDF's own text, so the same file
 * gives the same verdict every time:
 *
 *   facts      no number, tool, employer, title, project or credential the profile does not hold
 *   identity   the name, contact, education and dates printed are the profile's own
 *   pdf        the file was written, is a PDF, and its text can be read back
 *   sections   experience, education and skills (and projects, when there are any) are on the page
 *   layout     within the page limit, and every line that was meant to be printed is in the text
 *   job        the folder, the posting and the file are this job's and no other's
 *
 * One failed check fails the resume. The report is written next to it as validation.json.
 */
import path from "node:path";
import { DOCUMENTS } from "../config.js";
import type { QueueEntry } from "../jobs/queue.js";
import type { Profile } from "../profile/schema.js";
import { foldText, looksLikePdf, pdfText, sha256 } from "./pdfText.js";
import { citationText, resumeView } from "./render.js";
import { headlineProblems, unsupportedClaims, type Tailored } from "./tailor.js";
import { jdFingerprint } from "./versions.js";

export type Check = { id: string; ok: boolean; detail: string };
export type ValidationReport = {
  ok: boolean;
  jobId: string;
  checkedAt: string;
  checks: Check[];
  /** The claims the draft makes that the profile does not support. */
  unsupported: string[];
  pdf: { path: string; sha256: string | null; pages: number; bytes: number };
};

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const overlaps = (a: string, b: string) => a.toLowerCase().includes(b.toLowerCase()) || b.toLowerCase().includes(a.toLowerCase());

/** The profile as one lower-case text, for asking whether it mentions a word at all. */
export const profileCorpus = (profile: Profile): string =>
  JSON.stringify({ e: profile.experience, p: profile.projects, s: profile.skills, f: profile.facts, su: profile.summary, ed: profile.education, a: profile.answers, pub: profile.publications }).toLowerCase();

/** Tools and languages from DOCUMENTS.techTerms that the draft names, in any case, and the profile never does. */
export function unsupportedTools(t: Tailored, profile: Profile): string[] {
  return textTools([t.summary, ...t.skills, ...t.experience.flatMap((e) => e.bullets), ...t.projects.flatMap((p) => p.bullets)].join("\n"), profile);
}

/** Tools and languages from DOCUMENTS.techTerms that one piece of text names, in any case, and the profile never does. */
export function textTools(source: string, profile: Profile): string[] {
  const corpus = profileCorpus(profile);
  const text = source.toLowerCase();
  const has = (hay: string, term: string) => new RegExp(`(^|[^a-z0-9+#.])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9+#])`).test(hay);
  return DOCUMENTS.techTerms.filter((term) => has(text, term) && !has(corpus, term));
}

/** Employers, titles and projects the draft names that are not the profile's own, exactly as the profile has them. */
export function unsupportedEntries(t: Tailored, profile: Profile): string[] {
  const bad: string[] = [];
  for (const e of t.experience) {
    const src = profile.experience.find((x) => overlaps(x.company, e.company));
    if (!src) bad.push(`employer "${e.company}" is not in the profile`);
    else if (!same(src.title, e.title)) bad.push(`title "${e.title}" at ${src.company} is not the profile's "${src.title}"`);
  }
  for (const p of t.projects) if (!profile.projects.some((x) => overlaps(x.name, p.name))) bad.push(`project "${p.name}" is not in the profile`);
  return bad;
}

export type ValidateInput = {
  profile: Profile;
  entry: Pick<QueueEntry, "job">;
  tailored: Tailored;
  /** The PDF's bytes, or null when it was not written. */
  pdf: Buffer | null;
  pdfPath: string;
  /** The text the claims may borrow from: the company, the title and the posting. */
  posting: string;
  /** The posting fingerprint the folder says it was written for. */
  writtenFor?: { jobId: string; jdFingerprint: string };
};

export function validateResume(i: ValidateInput): ValidationReport {
  const checks: Check[] = [];
  const add = (id: string, ok: boolean, detail: string) => checks.push({ id, ok, detail: ok ? detail || "ok" : detail });
  const { profile, tailored: t, entry } = i;

  // Facts: every claim, tool, employer, title and project is the profile's.
  const claims = unsupportedClaims(t, profile, i.posting);
  const tools = unsupportedTools(t, profile);
  const entries = unsupportedEntries(t, profile);
  const unsupported = [...new Set([...claims, ...tools, ...entries])];
  add("facts.claims", !claims.length, claims.length ? `not in the profile: ${claims.slice(0, 10).join(", ")}` : "every number and name is in the profile");
  add("facts.tools", !tools.length, tools.length ? `tools or languages the profile never mentions: ${tools.join(", ")}` : "every tool and language is in the profile");
  add("facts.entries", !entries.length, entries.length ? entries.slice(0, 6).join("; ") : "employers, titles and projects match the profile");

  const headline = headlineProblems(t, entry.job);
  add("headline.direction", !headline.length, headline.length ? `the headline is not a role direction: ${headline.join(", ")}` : "the headline is a role direction");

  // The PDF itself.
  const bytes = i.pdf?.length ?? 0;
  const isPdf = !!i.pdf && bytes > 0 && looksLikePdf(i.pdf);
  add("pdf.generated", isPdf, isPdf ? `${bytes} bytes` : i.pdf ? "the file is not a whole PDF" : "the PDF was not written");
  const read = isPdf && i.pdf ? pdfText(i.pdf) : { pages: [], text: "" };
  const folded = foldText(read.text);
  const name = `${profile.name.first} ${profile.name.last}`;
  const extractable = folded.length >= 200 && folded.includes(foldText(name));
  add("pdf.text", extractable, extractable ? `${read.text.length} characters of text` : "no readable text: an ATS would see an empty resume");
  const shows = (s: string) => !foldText(s) || folded.includes(foldText(s));

  // Identity, education and dates as the profile has them.
  if (extractable) {
    const view = resumeView(profile, t) as { experience: { company: string; when: string }[]; education: { school: string; degree: string; when: string }[] };
    const wrong = [
      ...[profile.email].filter((x) => !shows(x)).map((x) => `contact "${x}"`),
      ...view.education.flatMap((e) => [e.school, e.degree, e.when].filter((x) => !shows(x)).map((x) => `education "${x}"`)),
      ...view.experience.filter((e) => e.when && !shows(e.when)).map((e) => `dates "${e.when}" at ${e.company}`),
      // A paper is printed whole, in the profile's wording, with its status: never left out and never reworded.
      ...profile.publications.filter((p) => !shows(citationText(p))).map((p) => `publication "${p.title.slice(0, 50)}"`),
    ];
    add("identity", !wrong.length, wrong.length ? `not printed as the profile has it: ${wrong.slice(0, 6).join(", ")}` : "name, contact, education and dates match the profile");
  } else add("identity", false, "cannot be checked without readable text");

  // Sections.
  // A template may print projects under experience, so their heading is not required; every project line is checked below.
  const wanted = [...DOCUMENTS.requiredSections];
  const lower = read.text.toLowerCase();
  const missing = wanted.filter((s) => !lower.includes(s));
  add("sections", extractable && !missing.length, missing.length ? `missing: ${missing.join(", ")}` : extractable ? wanted.join(", ") : "cannot be checked without readable text");

  // Layout: the page limit, and nothing meant to be printed is missing from the text.
  const pages = read.pages.length;
  add("layout.pages", isPdf && pages > 0 && pages <= DOCUMENTS.resumePages, `${pages} page(s), at most ${DOCUMENTS.resumePages}`);
  const lines = [t.headline, ...t.skills, ...t.experience.flatMap((e) => [e.company, ...e.bullets]), ...t.projects.flatMap((p) => [p.name, ...p.bullets])];
  const clipped = extractable ? lines.filter((l) => !shows(l)) : lines;
  add("layout.clipped", extractable && !clipped.length, clipped.length ? `${clipped.length} line(s) not in the PDF's text, first: "${(clipped[0] ?? "").slice(0, 60)}"` : "every line is printed");

  // It is this job's resume.
  const folder = path.basename(path.dirname(i.pdfPath));
  const folderOk = folder.endsWith(`_${entry.job.id}`) || folder === entry.job.id;
  const forOk = !i.writtenFor || (i.writtenFor.jobId === entry.job.id && i.writtenFor.jdFingerprint === jdFingerprint(entry));
  add("job.match", folderOk && forOk, !folderOk ? `the file is in ${folder}, not this job's folder` : !forOk ? "the resume was written for another posting or an older version of this one" : `written for ${entry.job.company} | ${entry.job.title} [${entry.job.id}]`);

  return {
    ok: checks.every((c) => c.ok),
    jobId: entry.job.id,
    checkedAt: new Date().toISOString(),
    checks,
    unsupported,
    pdf: { path: i.pdfPath, sha256: isPdf && i.pdf ? sha256(i.pdf) : null, pages, bytes },
  };
}

/** The failed checks, one line each, for a reason in the queue. */
export const failures = (r: Pick<ValidationReport, "checks">): string[] => r.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`);
