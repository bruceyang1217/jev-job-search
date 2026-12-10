import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { citationHtml, citationText, formatPhone, fullSummary, resumeView, skillGroups } from "../src/documents/render.js";
import { headlineProblems, Tailored } from "../src/documents/tailor.js";
import { renderTemplate } from "../src/documents/template.js";
import { checkTemplate } from "../src/documents/templates.js";
import { ProfileSchema, type Profile } from "../src/profile/schema.js";

const example = JSON.parse(readFileSync(new URL("../data/profile.example.json", import.meta.url), "utf8")) as Record<string, unknown>;
const profile = (over: Record<string, unknown> = {}): Profile => ProfileSchema.parse({ ...example, ...over });
const draft = (over: Record<string, unknown> = {}): Tailored =>
  Tailored.parse({
    headline: "Backend Software Engineer",
    summary: "Works across backend services and data pipelines.",
    skills: ["Python", "PostgreSQL", "Git"],
    experience: [{ company: "Example Corp", title: "Software Engineer Intern", bullets: ["Shipped a feature used by many people."] }],
    projects: [{ name: "Example App", bullets: ["Built and launched an iOS app."] }],
    ...over,
  });

describe("phone", () => {
  it("prints a North American number as +1 (555) 555-0123, and any other as the code and digits", () => {
    expect(formatPhone({ countryCode: "+1", national: "5555550123" })).toBe("+1 (555) 555-0123");
    expect(formatPhone({ countryCode: "+44", national: "2071234567" })).toBe("+44 2071234567");
  });
});

describe("dates on the resume", () => {
  it("prints a project's dates only when the profile has a start, and never 'to present' without one", () => {
    const p = profile({ projects: [{ name: "Example App", role: "", start: "", end: "", bullets: ["Built and launched an iOS app."] }, { name: "Other", role: "Author", start: "2025-09", end: "present", bullets: ["Wrote it up for the team."] }] });
    const view = resumeView(p, draft({ projects: [{ name: "Example App", bullets: ["Built and launched an iOS app."] }, { name: "Other", bullets: ["Wrote it up for the team."] }] })) as { projects: { when: string }[] };
    expect(view.projects.map((x) => x.when)).toEqual(["", "Sep 2025 - Present"]);
  });
  it("prints a degree in progress as Expected, and a finished one as start - end", () => {
    const edu = (status: string) => ({ school: "S", degree: "BSc", field: "F", startMonth: 9, startYear: 2021, gradMonth: 6, gradYear: 2025, status });
    const when = (status: string) => (resumeView(profile({ education: [edu(status)] }), draft()) as { education: { when: string }[] }).education[0]?.when;
    expect(when("in_progress")).toBe("Expected Jun 2025");
    expect(when("completed")).toBe("Sep 2021 - Jun 2025");
  });
  it("carries the concentration and the school's place", () => {
    const view = resumeView(profile({ education: [{ school: "S", degree: "MS", field: "F", concentration: "Machine Learning", location: "Boston, MA", startMonth: 9, startYear: 2025, gradMonth: 5, gradYear: 2027, status: "in_progress" }] }), draft()) as { education: { concentration: string; location: string }[] };
    expect(view.education[0]).toMatchObject({ concentration: "Machine Learning", location: "Boston, MA" });
  });
});

describe("skill groups", () => {
  const groups = [
    { name: "Programming", items: ["Python", "SQL"] },
    { name: "Tools", items: ["Git", "Docker"] },
  ];
  const p = { skills: { languages: [], frameworks: [], tools: [], groups } };
  it("keeps the writer's order inside each group and drops an empty group", () => {
    expect(skillGroups(p, ["Git", "Python"])).toEqual([{ name: "Programming", items: "Python" }, { name: "Tools", items: "Git" }]);
    expect(skillGroups(p, ["Docker"])).toEqual([{ name: "Tools", items: "Docker" }]);
  });
  it("matches a plural and a different case, and puts the rest under Other", () => {
    expect(skillGroups(p, ["python", "Rust"])).toEqual([{ name: "Programming", items: "python" }, { name: "Other", items: "Rust" }]);
  });
  it("is one group called Skills when the profile has none", () => {
    expect(skillGroups({ skills: { languages: [], frameworks: [], tools: [] } }, ["Python", "Git"])).toEqual([{ name: "Skills", items: "Python, Git" }]);
  });
});

describe("the summary opening", () => {
  it("starts with the person's own words, once", () => {
    const opening = "MS in Computing Science, Example University, graduating May 2027.";
    const p = profile({ resume: { path: "/x/resume.pdf", filename: "resume.pdf", summaryOpening: opening } });
    expect(fullSummary(p, { summary: "Works on backend services." })).toBe(`${opening} Works on backend services.`);
    expect(fullSummary(p, { summary: `${opening} Works on backend services.` })).toBe(`${opening} Works on backend services.`);
  });
  it("leaves the writer's summary alone when the profile has no opening", () => {
    expect(fullSummary(profile(), { summary: "Works on backend services." })).toBe("Works on backend services.");
  });
});

describe("a project's use-for line", () => {
  it("is optional and kept as the person wrote it", () => {
    const base = { name: "Example App", role: "", start: "", end: "", bullets: ["Built and launched an iOS app."] };
    const p = profile({ projects: [base, { ...base, name: "Other", useFor: "AI and robotics roles only." }] });
    expect(p.projects.map((x) => x.useFor)).toEqual([undefined, "AI and robotics roles only."]);
  });
});

describe("the headline", () => {
  const job = { company: "Affirm", title: "Software Engineer 1 - Backend" };
  it("accepts a role direction", () => {
    expect(headlineProblems({ headline: "Backend Software Engineer" }, job)).toEqual([]);
  });
  it("refuses the posting's exact title, the company's name, and a level or number", () => {
    expect(headlineProblems({ headline: "Software Engineer 1 - Backend" }, job)).toContain("it is the posting's exact job title");
    expect(headlineProblems({ headline: "Affirm Backend Engineer" }, job)).toContain("it names the company");
    expect(headlineProblems({ headline: "Software Engineer 1" }, job)).toContain("it has a number or level in it");
  });
});

const paper = { authors: ["A. One", "B. Two", "C. Three"], self: "B. Two", title: "A Study of Things: Results & Limits", venue: "CONF 2027", status: "submitted" as const };

describe("publications", () => {
  it("says submitted and under review, in the author order given, with the candidate in bold", () => {
    expect(citationText(paper)).toBe(`A. One, **B. Two**, C. Three, "A Study of Things: Results & Limits," submitted to CONF 2027 (under review).`);
    expect(citationHtml(paper)).toContain("A. One, <strong>B. Two</strong>, C. Three");
    expect(citationHtml(paper)).toContain("Results &amp; Limits");
    expect(citationHtml(paper)).toContain("submitted to CONF 2027 (under review)");
  });
  it("says accepted only when the profile says accepted, and defaults to submitted", () => {
    expect(citationText({ ...paper, status: "accepted" })).toContain("accepted to CONF 2027.");
    expect(citationText({ ...paper, status: "accepted" })).not.toContain("under review");
    expect(profile({ publications: [{ authors: ["A. One"], self: "A. One", title: "A Study of Things", venue: "CONF 2027" }] }).publications[0]?.status).toBe("submitted");
  });
  it("reaches the template as a citation, and the contact city can differ from the address", () => {
    const view = resumeView(profile({ publications: [paper], resume: { path: "/x/resume.pdf", filename: "resume.pdf", city: "Example City, ST" } }), draft()) as { publications: { citation: string }[]; home: string };
    expect(view.publications).toHaveLength(1);
    expect(view.home).toBe("Example City, ST");
  });
});

describe("templates", () => {
  it("accepts every stock template, and none of them holds a personal detail", () => {
    const root = new URL("../src/documents/templates/", import.meta.url);
    for (const name of readdirSync(root)) {
      const resume = readFileSync(new URL(`${name}/resume.html`, root), "utf8");
      expect(checkTemplate(resume, readFileSync(new URL(`${name}/cover.html`, root), "utf8"))).toEqual([]);
      expect(resume).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}|\(\d{3}\)\s*\d{3}|https?:\/\//i);
    }
  });
  it("prints a heading only when its list has something, with {{x.length}}", () => {
    expect(renderTemplate("{{#projects.length}}<h2>Projects</h2>{{/projects.length}}", { projects: [{ name: "a" }] })).toBe("<h2>Projects</h2>");
    expect(renderTemplate("{{#projects.length}}<h2>Projects</h2>{{/projects.length}}", { projects: [] })).toBe("");
  });
  it("accepts a page that prints {{email}} and its own groups, with no {{contact}}", () => {
    const html = "<h1>{{name}}</h1>{{phone}} | {{email}}{{#skillGroups}}<b>{{name}}</b>{{items}}{{/skillGroups}}{{#experience}}{{company}}{{/experience}}{{#education}}{{school}}{{concentration}}{{/education}}";
    expect(checkTemplate(html, null)).toEqual([]);
  });
});
