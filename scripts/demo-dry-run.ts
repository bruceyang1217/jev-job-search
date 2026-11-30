/**
 * An end-to-end dry run on this machine, with nothing sent anywhere:
 *
 *   job description -> tailored resume -> validation -> PDF -> the right file uploaded -> ready for review
 *
 * A sample job board is served on localhost with two postings and an application form. Each
 * posting gets its own tailored resume, validated and printed by Chrome; the form is opened in a
 * headless Chrome, mapped, filled, and the job's own resume is uploaded and read back. The run is
 * in REVIEW mode, so it stops before Submit and says the application waits for your approval.
 *
 *   npx tsx scripts/demo-dry-run.ts                  offline writer: orders the profile's own facts by the posting's words
 *   npx tsx scripts/demo-dry-run.ts --writer env     the writer in .env (DeepSeek with WRITER_BACKEND=openai, ...)
 *   --profile data/profile.json                      your profile (default: the made-up example)
 *   --out <dir>                                      where the documents go (default: a temporary folder)
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as netServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { BROWSER, childEnv, loadEnv, PATHS } from "../src/config.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const writerMode = arg("--writer") ?? "offline";
const out = path.resolve(arg("--out") ?? mkdtempSync(path.join(tmpdir(), "jev-demo-")));
const profileFile = arg("--profile");
loadEnv();

// Everything this run writes goes under --out, never into data/ or documents/.
const paths = PATHS as unknown as Record<string, string>;
paths.documents = path.join(out, "documents", "tailored");
paths.queue = path.join(out, "queue.json");
paths.plans = path.join(out, "plans.json");
paths.approvals = path.join(out, "approvals.json");
mkdirSync(paths.documents, { recursive: true });

const { Tailored, tailorJob, setDocumentPolicy, TailoringRefused } = await import("../src/documents/tailor.js");
const { readMetadata } = await import("../src/documents/versions.js");
const { resumeUploadProblem } = await import("../src/documents/guard.js");
const { ProfileSchema } = await import("../src/profile/schema.js");
const { mapForm } = await import("../src/forms/mapForm.js");
const { Page, sleep } = await import("../src/browser/cdp.js");
const { dump, goto } = await import("../src/browser/session.js");
const { uploadFile } = await import("../src/browser/fill.js");
const { verifyIntended } = await import("../src/browser/submit.js");
const { resolveMode, setMode, submitGate } = await import("../src/run/mode.js");
const { prepareResume } = await import("../src/run/pipeline.js");
type Profile = import("../src/profile/schema.js").Profile;
type QueueEntry = import("../src/jobs/queue.js").QueueEntry;

const example: Record<string, unknown> = JSON.parse(readFileSync(profileFile ?? PATHS.profileExample, "utf8"));
const master = path.join(out, "master-resume.pdf");
const profile: Profile = profileFile
  ? ProfileSchema.parse(example)
  : ProfileSchema.parse({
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
      facts: ["MS in Electrical and Computer Engineering, machine learning concentration."],
    });
if (!profileFile) writeFileSync(master, "%PDF-1.4\n% the made-up master resume\n%%EOF\n");

const POSTINGS = [
  { id: "demo-cv-001", company: "Acme Vision", title: "Computer Vision Engineer", description: "We build perception for warehouse robots. Required: Python, PyTorch, computer vision, OpenCV, model optimization. Preferred: TensorRT, ROS, C++. MS in Electrical and Computer Engineering or related." },
  { id: "demo-swe-002", company: "Acme Web", title: "Software Engineer, New Grad", description: "Join our product team. Required: TypeScript, React, Node.js, Docker. Preferred: experience shipping web dashboards." },
];

/**
 * The offline writer: no model, only the profile's own facts, ordered by how many of the posting's
 * words each one carries. It shows the pipeline without a key; a real writer rewrites as well.
 */
function offlineDraft(p: Profile, posting: string): string {
  const words = new Set(posting.toLowerCase().match(/[a-z+#.]{2,}/g) ?? []);
  const score = (s: string) => (s.toLowerCase().match(/[a-z+#.]{2,}/g) ?? []).filter((w) => words.has(w)).length;
  const by = <T>(xs: T[], f: (x: T) => string) => [...xs].sort((a, b) => score(f(b)) - score(f(a)));
  const skills = by([...p.skills.languages, ...p.skills.frameworks, ...p.skills.tools], (s) => s);
  const req = posting.match(/Required:(.*?)\.(?:\s|$)/)?.[1]?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  const pref = posting.match(/Preferred:(.*?)\.(?:\s|$)/)?.[1]?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
  const covered = skills.filter((s) => words.has(s.toLowerCase()));
  const projects = by(p.projects, (x) => x.bullets.join(" ")).filter((x, i) => i === 0 || score(x.bullets.join(" ")) > 0);
  return JSON.stringify(
    Tailored.parse({
      requirements: { required: req, preferred: pref },
      headline: posting.match(/^(.*?) at /)?.[1] ?? "Engineer",
      summary: p.summary,
      skills: skills.slice(0, 12),
      experience: by(p.experience, (e) => e.bullets.join(" ")).map((e) => ({ company: e.company, title: e.title, bullets: by(e.bullets, (b) => b) })),
      projects: projects.map((x) => ({ name: x.name, bullets: by(x.bullets, (b) => b) })),
      keywordsCovered: covered,
      keywordsMissing: req.filter((r) => !JSON.stringify(p).toLowerCase().includes(r.toLowerCase())),
    }),
  );
}

const entries: QueueEntry[] = [];
const board: Server = createServer((req, res) => {
  const id = (req.url ?? "").split("/")[2] ?? "";
  const p = POSTINGS.find((x) => x.id === id);
  if (req.method === "POST") {
    // Nothing should ever arrive here in a dry run.
    console.log("!! the sample board received a submission: the dry run must never send");
    process.exitCode = 1;
    return res.writeHead(200).end("received");
  }
  if (!p) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><body><h1>${p.title} at ${p.company}</h1><p>${p.description}</p>
    <form method="post" enctype="multipart/form-data" action="/apply/${p.id}">
      <label for="first">First name</label><input id="first" name="first" type="text" required>
      <label for="last">Last name</label><input id="last" name="last" type="text" required>
      <label for="email">Email</label><input id="email" name="email" type="email" required>
      <label for="resume">Resume/CV</label><input id="resume" name="resume" type="file" accept=".pdf" required>
      <button type="submit">Submit application</button>
    </form></body></html>`);
});
await new Promise<void>((r) => board.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(board.address() as AddressInfo).port}`;
for (const p of POSTINGS)
  entries.push({ job: { id: p.id, source: "demo", company: p.company, title: p.title, url: `${origin}/jobs/${p.id}`, ats: "other", locations: ["Boston, MA"], postedAt: null, terms: [], sponsorship: "unknown", degrees: [], category: null, description: p.description }, fit: { score: 0.82, decision: "apply", skipReason: null, reasons: [], components: {}, locationTier: "us", answers: {} }, preFilterReason: null, status: "queued", statusReason: null, attempts: 0, discoveredAt: new Date().toISOString(), updatedAt: new Date().toISOString(), appliedAt: null, notes: null, waitingFor: null, answers: [], replies: [], response: null } as QueueEntry);
writeFileSync(PATHS.queue, JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), entries }));

const posting = (e: QueueEntry) => `${e.job.title} at ${e.job.company}. ${e.job.description ?? ""}`;
// The offline writer goes through the same tailorJob, validator and printer as a model would; only the draft differs.
const tailor: typeof tailorJob = (pr, e, o) =>
  tailorJob(pr, e, writerMode === "env" ? o : { ...o, write: async (_p, _s, meta) => offlineDraft(profile, posting(entries.find((x) => x.job.id === meta.jobId) ?? e)) });

setDocumentPolicy({ resume: true, cover: false });
setMode(resolveMode(undefined, false));
console.log(`mode: REVIEW   writer: ${writerMode === "env" ? "from .env" : "offline (no model)"}   output: ${out}\n`);

// 1-3. Job description -> tailored resume -> validation -> PDF, for each posting.
for (const e of entries) {
  console.log(`== ${e.job.company} | ${e.job.title} [${e.job.id}]`);
  const held = await prepareResume(profile, e, tailor);
  if (held) {
    console.log(`   ${held}`);
    continue;
  }
  const folder = (await tailor(profile, e, { cover: false })).dir;
  const meta = readMetadata(folder)!;
  console.log(`   requires: ${meta.requirements.required.join(", ")}`);
  console.log(`   keywords covered: ${meta.keywords.covered.join(", ") || "-"}   missing: ${meta.keywords.missing.join(", ") || "-"}`);
  console.log(`   validation: ${meta.validation.ok ? "PASSED" : "FAILED " + meta.validation.failures.join("; ")}`);
  for (const f of ["resume.pdf", "resume.md", "jd.txt", "validation.json", "metadata.json"]) console.log(`   ${path.join(folder, f)}`);
  console.log(`   pdf sha256: ${meta.pdfSha256}\n`);
}

// 4-5. The form for the first posting, in a headless Chrome: mapped, filled, and the job's own resume uploaded and read back.
const port = await new Promise<number>((r) => {
  const s = netServer();
  s.listen(0, "127.0.0.1", () => {
    const p = (s.address() as AddressInfo).port;
    s.close(() => r(p));
  });
});
const chromeDir = mkdtempSync(path.join(tmpdir(), "jev-demo-chrome-"));
const chrome = spawn(BROWSER.chromePath, ["--headless=new", `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${chromeDir}`, "--no-first-run", "about:blank"], { stdio: "ignore", env: childEnv() });
try {
  for (let i = 0; i < 120 && !(await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.ok, () => false)); i++) await sleep(250);
  const e = entries[0]!;
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json()) as import("../src/browser/cdp.js").Target;
  const page = await Page.attach(target);
  await goto(page, e.job.url);
  const d = await dump(page);
  // JEV maps the form in a real run. Here, with no key, the name boxes are named by their labels.
  const keyFor = (label: string) => (/first/i.test(label) ? "first_name" : /last/i.test(label) ? "last_name" : "leave_blank");
  const jev = { usage: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }, decide: async (_s: unknown, q: Record<string, unknown>) => Object.fromEntries(Object.keys(q).map((id) => [id, { type: "choice", choice: keyFor(d.fields.find((f) => f.id === id)?.label ?? ""), probabilities: {}, confidence: 0.99 }])) } as never;
  const plan = await mapForm(jev, profile, e.job as never, d);
  for (const f of plan.fills) await page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(f.selector)}); el.value = ${JSON.stringify(f.value)}; el.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  const upload = plan.uploads[0]!;
  const problem = resumeUploadProblem(e.job.id, upload.path, { tailored: true, master: profile.resume.path });
  console.log(`== Application form for ${e.job.company} | ${e.job.title}`);
  console.log(`   resume selected for upload: ${upload.path}`);
  console.log(`   belongs to this job and matches its validated hash: ${problem ? "NO, " + problem : "yes"}`);
  const why = await uploadFile(page, upload.selector, upload.path);
  console.log(`   upload: ${why ?? "attached and shown by the page"}`);
  const wrong = await verifyIntended(page, plan, []);
  console.log(`   read back: ${wrong.length ? wrong.join("; ") : "every value and the file are on the page"}`);
  // 6. REVIEW mode: not sent.
  const gate = submitGate(e.job.id, plan, { master: profile.resume.path });
  console.log(`   submit: ${gate.ok ? "allowed" : "held. " + gate.reason}`);
  console.log(`\nApplication ready for review. Nothing was sent. Approve the resume in the dashboard (npx jev report, Resume review) or with npx jev review ${e.job.id} --approve.`);
  page.close();
} catch (err) {
  if (err instanceof TailoringRefused) console.log(err.message);
  throw err;
} finally {
  chrome.kill();
  board.close();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(chromeDir, { recursive: true, force: true });
}
