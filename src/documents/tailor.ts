/**
 * A resume and a cover letter written for one job, from the profile and the posting, by the
 * writer. Every line of them is checked against the profile before it is kept: a number the
 * profile does not hold, or a name of a tool or a place the profile never mentions, is a claim
 * the candidate did not make, and the document is refused. The method follows the drafter and
 * verifier workflow of MadsLorentzen/ai-job-search (MIT), redone here in code against the profile.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DOCUMENTS, PATHS } from "../config.js";
import { candidateContext, contextFingerprint, runWriter, writerLabel } from "../answers/resolve.js";
import { jobContext } from "../answers/context.js";
import type { QueueEntry } from "../jobs/queue.js";
import type { Profile } from "../profile/schema.js";
import { hashOf } from "../util/cache.js";
import { coverHtml, fullSummary, prettyMonth, printPdf, resumeHtml } from "./render.js";
import { sha256 } from "./pdfText.js";
import { failures, unsupportedEntries, unsupportedTools, validateResume, type ValidationReport } from "./validate.js";
import { folderFor, jdFingerprint, jdText, masterFingerprint, readMetadata, type Metadata } from "./versions.js";

export const Tailored = z.object({
  /** One line under the name: the role the candidate is applying for, in the posting's words. */
  headline: z.string().min(3).max(120),
  /** Two or three sentences, written for this posting. */
  summary: z.string().min(40).max(900),
  /** The skills that matter for this posting, most relevant first, each one taken from the profile. A longer list is cut, not refused. */
  skills: z.array(z.string().min(1).max(60)).min(3).transform((a) => a.slice(0, DOCUMENTS.maxSkills)),
  /** The profile's jobs, with the bullets that matter for this posting, in the profile's own words. */
  experience: z.array(z.object({ company: z.string(), title: z.string(), bullets: z.array(z.string().min(10).max(400)).min(1).transform((b) => b.slice(0, DOCUMENTS.maxBullets)) })).min(1),
  projects: z.array(z.object({ name: z.string(), bullets: z.array(z.string().min(10).max(400)).min(1).transform((b) => b.slice(0, DOCUMENTS.maxBullets)) })).default([]),
  coverLetter: z.object({ greeting: z.string().max(80), paragraphs: z.array(z.string().min(40).max(1200)).min(2).transform((p) => p.slice(0, 5)), closing: z.string().max(80) }).optional(),
  /** The posting's keywords the resume now carries, and the ones the profile cannot support. */
  keywordsCovered: z.array(z.string()).default([]),
  keywordsMissing: z.array(z.string()).default([]),
  /** The posting read as a hiring manager would: what it requires and what it would like. */
  requirements: z.object({ required: z.array(z.string()).default([]), preferred: z.array(z.string()).default([]) }).default({ required: [], preferred: [] }),
});
export type Tailored = z.infer<typeof Tailored>;

export type Documents = { dir: string; resume: string; cover: string | null; coverText: string | null; json: string; meta?: Metadata };

/**
 * A tailored resume that could not be written, or was written and did not pass the validator. The
 * job is set aside for the person (REVIEW_REQUIRED); the master resume is never sent in its place.
 */
export class TailoringRefused extends Error {
  constructor(
    message: string,
    readonly report: ValidationReport | null = null,
    readonly dir: string | null = null,
  ) {
    super(message);
  }
}

/** What this run wants: a resume written per job, and a cover letter wherever a form has a box for one. A tailored resume is the default; --plain turns it off. */
let policy = { resume: true, cover: false };
export const documentPolicy = () => policy;
export const setDocumentPolicy = (p: { resume: boolean; cover: boolean }) => {
  policy = p;
};

const SYSTEM = [
  "You write a one-page resume and, when asked, a one-page cover letter for one candidate and one job posting. You are given the candidate's facts, experience, projects and skills, the voice rules, and the posting.",
  "Reply with one JSON object and nothing else: {\"requirements\": {\"required\": [string], \"preferred\": [string]}, \"headline\": string, \"summary\": string, \"skills\": [string], \"experience\": [{\"company\": string, \"title\": string, \"bullets\": [string]}], \"projects\": [{\"name\": string, \"bullets\": [string]}], \"coverLetter\": {\"greeting\": string, \"paragraphs\": [string], \"closing\": string} | omitted, \"keywordsCovered\": [string], \"keywordsMissing\": [string]}.",
  "",
  "First read the posting. requirements.required lists the qualifications it says a candidate must have; requirements.preferred the ones it calls preferred, a plus or nice to have. Short phrases in the posting's words.",
  "",
  "Truth comes first.",
  "- Every company, title, project, date, number, tool, language, place and credential comes from the candidate's facts. Never add one. A keyword the posting wants and the candidate's facts do not support goes in keywordsMissing, never in the resume.",
  "- Bullets are the candidate's own bullets. You may reorder them, pick the ones that matter for this posting, shorten them, and rewrite one for clarity and impact: lead with a strong verb, put the result first, use the posting's term where the bullet already says the same thing. You may not add a number, a tool, a language or an outcome that the bullet did not have, and you may not make a result bigger than the bullet says.",
  "- Company names, job titles and project names are written exactly as the facts have them.",
  "- The page prints the candidate's publications itself, exactly as the profile has them. Never write a publication, a co-author, a venue or a result into the summary, a bullet or a cover letter, and never call a paper published or accepted: the profile's status is the only word on it.",
  "- Work authorization, citizenship, education and dates are exactly as given and are not mentioned unless the posting asks.",
  "",
  "What makes it tailored.",
  "- The headline is a role direction of two to four words that the facts support, such as \"Backend Software Engineer\" or \"Machine Learning Engineer\". It is never the posting's exact job title, never a level or a number, and never the company's name.",
  "- The summary is one or two sentences on the direction the candidate brings and why it fits this posting. It does not repeat, paraphrase or reuse a number from any experience or project bullet.",
  "- Skills: only skills the facts hold, ordered by what the posting asks for first. Use the posting's spelling when the facts have the same thing.",
  "- Experience: every job from the facts, most recent first, with the bullets that speak to this posting. Projects: three or four, the ones closest to the posting, each with its bullets. A project that has a useFor line is included only when the posting is in the areas that line names, and left out otherwise.",
  "- The cover letter must read as the candidate typed it in one go, in the register of the voice rules and the example in them: short plain sentences, mostly under 20 words, concrete things that shipped, no stock phrases of any kind, no dashes as punctuation, no semicolons, no exclamation marks, no lists of three adjectives, no \"not only X but Y\". It says what was built and what the candidate wants to do next, and stops. Under 240 words.",
  "- Cover letter, when asked: greeting, three or four paragraphs, closing. The closing is the sign-off words only (\"Sincerely,\" or \"Thank you for your time,\"); the name is printed under it by the page. Paragraph one names the role and one specific thing from the posting. The middle ties two or three concrete facts to what the posting asks for. The last says what the candidate wants to build there. It reads as the candidate typed it, follows the voice rules, and never claims to have done something the facts do not say. The company's own name and the posting's words are fine; nothing else that is not in the facts.",
  "- Plain words. No hype, no em dashes, no exclamation marks, no first-person in the resume bullets.",
].join("\n");

/** What the second pass is told to do with the first draft. It returns the same JSON shape, revised. */
const REVIEW_RULES = [
  "You are now the reviewer. Read the draft as the hiring manager for this posting would, then return the revised document in the same JSON shape.",
  "Cut every sentence that says nothing specific. Each bullet starts with a verb and carries one fact. No bullet repeats another.",
  "The summary adds direction, not repeated bullets: it names the area the candidate works in and how it fits this posting, in plain words, with no number from a bullet. The headline is a role direction, not the posting's job title.",
  "Skills: the posting's words first, then the rest; nothing the facts do not hold.",
  "Cover letter: the first sentence names something specific about this posting or company, never 'I am applying for'. One paragraph ties two or three facts to the posting's own asks. The last paragraph says what the candidate wants to build there. Three or four short paragraphs, each with something new, under 240 words in all.",
  "Read the letter aloud as the candidate. Any sentence a 20 year old engineer would not say to another engineer gets rewritten in plain words or cut. No stock phrases, no dashes as punctuation, no semicolons, no exclamation marks.",
  "Keep every number and name exactly as in the facts. Add nothing. Remove any claim the facts do not support.",
];

/**
 * What in a cover letter reads as machine-written: a stock phrase, a dash used as punctuation, an
 * exclamation mark, a sentence that runs on, a letter that runs long. Empty when it reads as typed.
 */
export function machineTells(t: Tailored): string[] {
  const letter = t.coverLetter;
  if (!letter) return [];
  const text = [letter.greeting, ...letter.paragraphs, letter.closing].join("\n");
  const lower = text.toLowerCase();
  const tells: string[] = DOCUMENTS.machinePhrases.filter((p) => lower.includes(p)).map((p) => `the phrase "${p}"`);
  if (/[\u2014\u2013]|\s-\s/.test(text)) tells.push("a dash used as punctuation");
  if (text.includes("!")) tells.push("an exclamation mark");
  if (/[;]/.test(text)) tells.push("a semicolon");
  const sentences = letter.paragraphs.join(" ").split(/(?<=[.?])\s+/).filter(Boolean);
  const long = sentences.filter((s) => s.split(/\s+/).length > DOCUMENTS.maxSentenceWords);
  if (long.length) tells.push(`${long.length} sentence(s) over ${DOCUMENTS.maxSentenceWords} words`);
  const words = letter.paragraphs.join(" ").split(/\s+/).length;
  if (words > DOCUMENTS.maxLetterWords) tells.push(`${words} words, over ${DOCUMENTS.maxLetterWords}`);
  const starts = letter.paragraphs.filter((p) => /^I\b/.test(p.trim())).length;
  if (letter.paragraphs.length >= 3 && starts === letter.paragraphs.length) tells.push("every paragraph starts with I");
  return tells;
}

/** Why a headline is not a role direction: the posting's own title, the company's name, or a level or number in it. Empty when it is one. */
export function headlineProblems(t: Pick<Tailored, "headline">, job: { company: string; title: string }): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const h = norm(t.headline);
  const problems: string[] = [];
  if (h && h === norm(job.title)) problems.push("it is the posting's exact job title");
  const company = norm(job.company);
  if (company && h.includes(company)) problems.push("it names the company");
  if (/\d/.test(t.headline)) problems.push("it has a number or level in it");
  return problems;
}

/** The claims a draft makes that the profile does not hold: numbers, and capitalized names of tools, places and companies. */
function claimChecker(profile: Profile, posting: string) {
  const raw = JSON.stringify({ e: profile.experience, p: profile.projects, s: profile.skills, f: profile.facts, su: profile.summary, ed: profile.education, pub: profile.publications, n: profile.name, l: profile.links, a: profile.address, b: profile.answers }).toLowerCase();
  // "18,000+" in the draft and "18,000" in the profile are the same number; "REST APIs" and "REST API" the same thing.
  const corpus = `${raw} ${raw.replace(/(\d),(?=\d{3})/g, "$1")}`;
  const postingCorpus = posting.toLowerCase();
  const plain = new Set<string>(DOCUMENTS.plainWords.map((w) => w.toLowerCase()));
  const known = (word: string, allowPosting: boolean) => {
    const forms = [word, word.replace(/s$/, ""), word.replace(/es$/, ""), `${word}s`];
    return forms.some((f) => f.length >= 2 && (corpus.includes(f) || (allowPosting && postingCorpus.includes(f))));
  };
  const bad = new Set<string>();
  const check = (text: string, allowPosting: boolean) => {
    for (const n of text.match(/\d[\d,.]*\s*(?:%|k\b|\+)?/g) ?? []) {
      const digits = n.replace(/[^\d]/g, "");
      // "0.82" is the profile's "0.82": a decimal is looked up as written, as well as by its digits.
      const written = n.replace(/[^\d.,]/g, "").replace(/[.,]+$/, "").replace(/(\d),(?=\d{3})/g, "$1");
      const seen = (hay: string) => hay.includes(digits) || (written.includes(".") && hay.includes(written));
      if (digits.length >= 2 && !seen(corpus) && !(allowPosting && seen(postingCorpus))) bad.add(n.trim());
    }
    const sentences = text.split(/(?<=[.!?:;])\s+|\n+/);
    for (const s of sentences) {
      const words = s.split(/\s+/);
      words.forEach((raw, i) => {
        const w = raw.replace(/^[("'\[]+|[)"',.:;!?\]]+$/g, "");
        if (i === 0) return;
        // "PostgreSQL-backed" is two words: the name is checked against the profile, and "backed" is an ordinary word.
        for (const part of w.split("-")) {
          if (!/^[A-Z][A-Za-z0-9+#.]{1,}$/.test(part) || plain.has(part.toLowerCase())) continue;
          if (known(part.toLowerCase(), allowPosting)) continue;
          bad.add(part);
        }
      });
    }
  };
  return { bad, check, known, plain, corpus };
}

/** The numbers and capitalized names in one piece of free text that the profile (or, for a form answer, the posting) does not hold. */
export function textClaims(text: string, profile: Profile, posting: string): string[] {
  const { bad, check } = claimChecker(profile, posting);
  check(text, true);
  return [...bad];
}

/** The claims a draft makes that the profile does not hold: numbers, and capitalized names of tools, places and companies. */
export function unsupportedClaims(t: Tailored, profile: Profile, posting: string): string[] {
  const { bad, check, known, plain, corpus } = claimChecker(profile, posting);
  check(t.headline, true);
  check(t.summary, true);
  // A skill is a phrase; it is the profile's when every word of it that carries meaning is.
  for (const s of t.skills) {
    const words = s.toLowerCase().split(/[^a-z0-9+#.]+/).filter((w) => w.length >= 3 && !plain.has(w));
    if (!corpus.includes(s.toLowerCase()) && !(words.length && words.every((w) => known(w, false)))) bad.add(s);
  }
  for (const e of t.experience) {
    if (!profile.experience.some((x) => x.company.toLowerCase().includes(e.company.toLowerCase()) || e.company.toLowerCase().includes(x.company.toLowerCase()))) bad.add(`job at ${e.company}`);
    for (const b of e.bullets) check(b, false);
  }
  for (const p of t.projects) {
    if (!profile.projects.some((x) => x.name.toLowerCase().includes(p.name.toLowerCase()) || p.name.toLowerCase().includes(x.name.toLowerCase()))) bad.add(`project ${p.name}`);
    for (const b of p.bullets) check(b, false);
  }
  if (t.coverLetter) for (const p of t.coverLetter.paragraphs) check(p, true);
  return [...bad];
}

/** A folder name a person can read: Company_Role_id, with anything that is not a letter or a digit folded to one underscore. */
const slug = (s: string) => s.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
export const documentsDir = (entry: Pick<QueueEntry, "job">) => path.join(PATHS.documents, `${slug(entry.job.company)}_${slug(entry.job.title)}_${entry.job.id}`);

/**
 * The tailored documents on disk for a job, or null when there are none that may be used: written
 * for this posting as it reads now, from the profile and master resume as they are now, passed by
 * the validator, and still the very file that passed (its SHA-256 matches the one recorded).
 * With an entry, the posting is checked too; without one, only the profile.
 */
export function documentsFor(jobId: string, profile?: Profile, entry?: Pick<QueueEntry, "job">): Documents | null {
  const dir = folderFor(jobId);
  if (!dir) return null;
  const json = path.join(dir, "tailored.json");
  if (!existsSync(json)) return null;
  try {
    const saved = z.object({ fingerprint: z.string(), tailored: Tailored }).parse(JSON.parse(readFileSync(json, "utf8")));
    const meta = readMetadata(dir);
    if (!meta || meta.jobId !== jobId || !meta.validation.ok || !meta.pdfSha256) return null;
    if (profile && (saved.fingerprint !== tailorFingerprint(profile) || meta.sourceFingerprint !== sourceFingerprint(profile))) return null;
    if (entry && meta.jdFingerprint !== jdFingerprint(entry)) return null;
    const resume = path.join(dir, "resume.pdf");
    const cover = path.join(dir, "cover.pdf");
    if (!existsSync(resume) || sha256(resume) !== meta.pdfSha256) return null;
    const letter = saved.tailored.coverLetter;
    return { dir, resume, cover: existsSync(cover) ? cover : null, coverText: letter ? [letter.greeting, ...letter.paragraphs, letter.closing].join("\n\n") : null, json, meta };
  } catch {
    return null;
  }
}

const tailorFingerprint = (profile: Profile) => hashOf(`${contextFingerprint(profile)}|${SYSTEM}|${profile.resume.summaryOpening ?? ""}|${writerLabel()}`);
/** What the resume was written from: the profile, the instructions, the writer and the master resume file. */
export const sourceFingerprint = (profile: Profile) => hashOf(`${tailorFingerprint(profile)}|${masterFingerprint(profile.resume.path)}`);

export const parse = (text: string): Tailored => {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("the writer did not return JSON");
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new Error(`the writer's JSON does not parse: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
  }
  const r = Tailored.safeParse(raw);
  if (!r.success) throw new Error(`the draft is not in the expected shape: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).slice(0, 4).join("; ")}`);
  return r.data;
};

/**
 * One writer call whose reply must be a Tailored draft. A reply that is not (no JSON, broken JSON,
 * the wrong shape) is sent back with what was wrong, up to DOCUMENTS.schemaRetries times.
 */
export async function draftWith(write: (prompt: string) => Promise<string>, prompt: string): Promise<Tailored> {
  let ask = prompt;
  let last = "";
  for (let attempt = 0; attempt <= DOCUMENTS.schemaRetries; attempt++) {
    const text = await write(ask);
    try {
      return parse(text);
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
      ask = `${prompt}\n\nYour last reply could not be used: ${last}. Reply again with one JSON object in exactly the shape the instructions give, and nothing else.`;
    }
  }
  throw new TailoringRefused(`the writer did not return a usable draft after ${DOCUMENTS.schemaRetries + 1} tries: ${last}`);
}

/**
 * Writes the documents for one job: asks the writer, checks every claim against the profile (once
 * more with the unsupported ones named, if the first draft had any), renders the PDFs, and keeps
 * them under documents/tailored/<Company>_<Role>_<job id>/. Existing documents for the same profile are reused unless fresh.
 */
const inflight = new Map<string, Promise<Documents & { tailored: Tailored; reused: boolean }>>();

/** One job's documents are written once at a time: a second call while the first is running joins it. */
/** The writer a draft is asked of: the configured one unless a caller (a rehearsal, a test) gives its own. */
export type Write = (prompt: string, system: string, meta: { purpose: "tailor"; jobId: string }) => Promise<string>;
export type TailorOptions = { cover: boolean; fresh?: boolean; write?: Write };

export function tailorJob(profile: Profile, entry: QueueEntry, opts: TailorOptions): Promise<Documents & { tailored: Tailored; reused: boolean }> {
  const running = inflight.get(entry.job.id);
  if (running && !opts.fresh) return running;
  const p = tailorJobNow(profile, entry, opts).finally(() => inflight.delete(entry.job.id));
  inflight.set(entry.job.id, p);
  return p;
}

async function tailorJobNow(profile: Profile, entry: QueueEntry, opts: TailorOptions): Promise<Documents & { tailored: Tailored; reused: boolean }> {
  const have = opts.fresh ? null : documentsFor(entry.job.id, profile, entry);
  if (have && (!opts.cover || have.cover)) {
    const saved = JSON.parse(readFileSync(have.json, "utf8")) as { tailored: Tailored };
    return { ...have, tailored: saved.tailored, reused: true };
  }
  const opening = profile.resume.summaryOpening?.trim();
  const printedOpening = opening ? `\n\nThe page prints this at the start of the summary: "${opening}" Write the summary field as only what follows it, and do not repeat any part of that opening.` : "";
  const system = `${SYSTEM}${printedOpening}\n\nThe candidate:\n${JSON.stringify(candidateContext(profile), null, 1)}`;
  const job = jobContext(entry);
  const posting = `${entry.job.company} ${entry.job.title} ${entry.job.description ?? ""}`;
  const write = (p: string) => (opts.write ?? runWriter)(p, system, { purpose: "tailor", jobId: entry.job.id });
  let prompt = JSON.stringify({ job, write_cover_letter: opts.cover }, null, 1);
  let tailored = await draftWith(write, prompt);
  if (DOCUMENTS.review) {
    // A second pass with fresh eyes, as a reviewer would read it: cuts filler, sharpens the opening, keeps every fact.
    const reviewed = JSON.stringify({ job, write_cover_letter: opts.cover, draft_to_review: tailored, review_rules: REVIEW_RULES }, null, 1);
    const requirements = tailored.requirements;
    tailored = await draftWith(write, reviewed);
    if (!tailored.requirements.required.length && !tailored.requirements.preferred.length) tailored = { ...tailored, requirements };
  }
  const allClaims = (t: Tailored) => [...new Set([...unsupportedClaims(t, profile, posting), ...unsupportedTools(t, profile), ...unsupportedEntries(t, profile)])];
  let claims = allClaims(tailored);
  let tells = machineTells(tailored);
  let headline = headlineProblems(tailored, entry.job);
  if (claims.length || tells.length || headline.length) {
    prompt = JSON.stringify(
      {
        job,
        write_cover_letter: opts.cover,
        ...(headline.length ? { rewrite_the_headline: `${headline.join(" and ")}. Write a role direction of two to four words instead, such as the kind of engineer the facts support.` } : {}),
        ...(claims.length ? { remove_these_claims_the_facts_do_not_support: claims } : {}),
        ...(tells.length ? { rewrite_the_cover_letter_without: tells, how: "Say the same things the way the candidate talks: short, plain, first person, the register of the voice rules. Do not swap one stock phrase for another." } : {}),
        previous_draft: tailored,
      },
      null,
      1,
    );
    tailored = await draftWith(write, prompt);
    // A draft that still claims what the profile does not say is printed all the same, so the validator's report shows
    // the person exactly what it claimed. It fails there and is never attached.
    claims = allClaims(tailored);
    tells = machineTells(tailored);
    headline = headlineProblems(tailored, entry.job);
    if (tells.length) throw new Error(`the cover letter still reads as machine-written: ${tells.slice(0, 5).join(", ")}`);
  }
  const dir = documentsDir(entry);
  mkdirSync(dir, { recursive: true });
  const resume = path.join(dir, "resume.pdf");
  // The master resume is never written over, wherever the profile keeps it.
  if (profile.resume.path && path.resolve(profile.resume.path) === path.resolve(resume)) throw new TailoringRefused("the profile's resume path points into the tailored folder; it would be overwritten");
  // A resume over the page limit loses its last project bullets, then its last experience bullets, until it fits.
  let fitted = tailored;
  let printError: string | null = null;
  try {
    for (let round = 0; round < 8; round++) {
      const pages = await printPdf(resumeHtml(profile, fitted), resume);
      if (pages <= DOCUMENTS.resumePages) break;
      const trimmed = trimOnce(fitted);
      if (!trimmed) break;
      fitted = trimmed;
    }
  } catch (err) {
    printError = err instanceof Error ? err.message : String(err);
  }
  let cover: string | null = null;
  if (opts.cover && fitted.coverLetter && !printError) {
    cover = path.join(dir, "cover.pdf");
    await printPdf(coverHtml(profile, entry, fitted), cover);
  }
  const at = new Date().toISOString();
  writeFileSync(path.join(dir, "tailored.json"), JSON.stringify({ fingerprint: tailorFingerprint(profile), job: { id: entry.job.id, company: entry.job.company, title: entry.job.title, url: entry.job.url }, at, tailored: fitted }, null, 2));
  writeFileSync(path.join(dir, "resume.md"), resumeMarkdown(profile, fitted));
  writeFileSync(path.join(dir, "jd.txt"), jdText(entry));
  const report = validateResume({ profile, entry, tailored: fitted, pdf: !printError && existsSync(resume) ? readFileSync(resume) : null, pdfPath: resume, posting, writtenFor: { jobId: entry.job.id, jdFingerprint: jdFingerprint(entry) } });
  if (printError) report.checks.unshift({ id: "pdf.print", ok: false, detail: printError });
  report.ok = report.checks.every((c) => c.ok);
  writeFileSync(path.join(dir, "validation.json"), JSON.stringify(report, null, 2));
  const meta: Metadata = {
    version: 1,
    company: entry.job.company,
    title: entry.job.title,
    jobId: entry.job.id,
    url: entry.job.url,
    jdFingerprint: jdFingerprint(entry),
    sourceFingerprint: sourceFingerprint(profile),
    generatedAt: at,
    writer: writerLabel(),
    validation: { ok: report.ok, failures: failures(report) },
    pdfSha256: report.pdf.sha256,
    keywords: { covered: fitted.keywordsCovered, missing: fitted.keywordsMissing },
    requirements: fitted.requirements,
  };
  writeFileSync(path.join(dir, "metadata.json"), JSON.stringify(meta, null, 2));
  if (!report.ok) throw new TailoringRefused(`the tailored resume did not pass validation (${path.join(dir, "validation.json")}): ${failures(report).slice(0, 3).join("; ")}`, report, dir);
  const letter = fitted.coverLetter;
  return { dir, resume, cover, coverText: letter ? [letter.greeting, ...letter.paragraphs, letter.closing].join("\n\n") : null, json: path.join(dir, "tailored.json"), tailored: fitted, reused: false, meta };
}

/** Drops one bullet: the last of the last project with more than one, else the last of the last job with more than one. */
export function trimOnce(t: Tailored): Tailored | null {
  for (let i = t.projects.length - 1; i >= 0; i--) {
    const p = t.projects[i];
    if (p && p.bullets.length > 1) return { ...t, projects: t.projects.map((x, j) => (j === i ? { ...x, bullets: x.bullets.slice(0, -1) } : x)) };
  }
  if (t.projects.length > 1) return { ...t, projects: t.projects.slice(0, -1) };
  for (let i = t.experience.length - 1; i >= 0; i--) {
    const e = t.experience[i];
    if (e && e.bullets.length > 1) return { ...t, experience: t.experience.map((x, j) => (j === i ? { ...x, bullets: x.bullets.slice(0, -1) } : x)) };
  }
  return null;
}

/** The resume as plain Markdown, next to the PDF, for reading and for pasting. */
export function resumeMarkdown(profile: Profile, t: Tailored): string {
  const lines = [`# ${profile.name.first} ${profile.name.last}`, t.headline, "", fullSummary(profile, t), "", `**Skills:** ${t.skills.join(", ")}`, "", "## Experience"];
  for (const e of t.experience) {
    const src = profile.experience.find((x) => x.company.toLowerCase().includes(e.company.toLowerCase()) || e.company.toLowerCase().includes(x.company.toLowerCase()));
    lines.push("", `**${e.title}**, ${e.company}${src ? ` (${prettyMonth(src.start)} to ${src.current ? "present" : prettyMonth(src.end)})` : ""}`);
    for (const b of e.bullets) lines.push(`- ${b}`);
  }
  if (t.projects.length) {
    lines.push("", "## Projects");
    for (const p of t.projects) {
      lines.push("", `**${p.name}**`);
      for (const b of p.bullets) lines.push(`- ${b}`);
    }
  }
  lines.push("", "## Education");
  for (const e of profile.education) lines.push(`- ${e.degree}, ${e.field}${e.minor ? `, minor in ${e.minor}` : ""}, ${e.school}, ${e.startYear} to ${e.status === "in_progress" ? "expected " : ""}${e.gradYear}`);
  return lines.join("\n") + "\n";
}
