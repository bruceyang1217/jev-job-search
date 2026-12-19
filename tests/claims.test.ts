import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkWrittenAnswer, isWrittenAnswer, sentencesOf } from "../src/answers/claims.js";
import { ProfileSchema } from "../src/profile/schema.js";
import type { JevClient } from "../src/jev/client.js";

const profile = ProfileSchema.parse(JSON.parse(readFileSync(new URL("../data/profile.example.json", import.meta.url), "utf8")));
const job = { company: "Acme", title: "Software Engineer", description: "Acme builds tools for logistics teams." };
const q = "Tell us about an application you built yourself.";
const jev = (noul: number | Error) => ({ decide: async (_state: unknown, questions: Record<string, unknown>) => { if (noul instanceof Error) throw noul; return Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul", noul, legend: {} }])); } }) as unknown as JevClient;

describe("which answers are checked", () => {
  it("checks prose in a text box or a text area, and not a short value or a choice", () => {
    expect(isWrittenAnswer("textarea", "I built Example App and launched it as the only engineer on the project.")).toBe(true);
    expect(isWrittenAnswer("text", "I built Example App and launched it as the only engineer on the project.")).toBe(true);
    expect(isWrittenAnswer("textarea", "1 week")).toBe(false);
    expect(isWrittenAnswer("select", "I built Example App and launched it as the only engineer on the project.")).toBe(false);
  });
});

describe("the claim check on a written answer", () => {
  const clean = "I built Example App and launched it as the only engineer. It is an iOS app that many people use.";
  it("passes an answer made of the profile's own facts", async () => {
    expect(await checkWrittenAnswer(jev(0.1), profile, job, q, clean)).toEqual({ holds: false, why: [] });
  });
  it("holds an answer with a number the profile lacks, without asking JEV", async () => {
    const r = await checkWrittenAnswer(jev(0), profile, job, q, "I built Example App and cut load time by 63% for users.");
    expect(r.holds).toBe(true);
    expect(r.why.join(" ")).toContain("63%");
  });
  it("holds an answer that names a tool or a name the profile lacks", async () => {
    const tool = await checkWrittenAnswer(jev(0), profile, job, q, "I built Example App with kubernetes and shipped it to users.");
    expect(tool.holds).toBe(true);
    expect(tool.why.join(" ")).toMatch(/kubernetes/i);
    const name = await checkWrittenAnswer(jev(0), profile, job, q, "I built Example App at the Zorblax hackathon and shipped it.");
    expect(name.holds).toBe(true);
  });
  it("lets the answer use the employer's own words from the posting", async () => {
    expect((await checkWrittenAnswer(jev(0.1), profile, job, q, "Acme builds tools for logistics teams, and I built Example App as the only engineer.")).holds).toBe(false);
  });
  it("holds an answer JEV says claims a result, reason or use the profile lacks", async () => {
    const r = await checkWrittenAnswer(jev(0.9), profile, job, q, "I built Example App because checking by hand took too long, and I measured success by using it every day.");
    expect(r.holds).toBe(true);
    expect(r.why.join(" ")).toMatch(/is not in the profile/);
  });
  it("shows JEV the posting and tells it facts about the employer come from there, and facts about the candidate from the profile", async () => {
    let state: { posting?: string; candidate_facts?: unknown } = {};
    let asked = "";
    const spy = { decide: async (s: typeof state, questions: Record<string, { instructions: string }>) => {
      state = s;
      asked = Object.values(questions)[0]?.instructions ?? "";
      return Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul", noul: 0.1, legend: {} }]));
    } } as unknown as JevClient;
    const r = await checkWrittenAnswer(spy, profile, { ...job, description: "Acme builds tools for logistics teams and trains models on routing data." }, q, "Acme trains models on routing data for logistics teams, and I built Example App as the only engineer.");
    expect(r.holds).toBe(false);
    expect(state.posting).toContain("trains models on routing data");
    expect(state.candidate_facts).toBeDefined();
    expect(asked).toMatch(/employer.*must be in the posting/);
    expect(asked).toMatch(/candidate.*must be in the candidate_facts/);
  });
  it("holds an answer it could not check, and checks the code part alone when there is no JEV", async () => {
    expect((await checkWrittenAnswer(jev(new Error("network down")), profile, job, q, clean)).holds).toBe(true);
    expect(await checkWrittenAnswer(undefined, profile, job, q, clean)).toEqual({ holds: false, why: [] });
  });
  it("holds an answer that talks about the profile instead of answering", async () => {
    const r = await checkWrittenAnswer(jev(0), profile, job, q, "I built Example App as the only engineer. My profile does not include usage numbers, so I cannot quote any.");
    expect(r.holds).toBe(true);
    expect(r.why.join(" ")).toMatch(/profile instead of answering/);
  });
  it("asks about every sentence, and names the one that is not in the profile", async () => {
    const asked: string[] = [];
    const picky = { decide: async (_s: unknown, questions: Record<string, { instructions: string }>) => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(questions)) { asked.push(v.instructions); out[k] = { type: "noul", noul: /live on my site/.test(v.instructions) ? 0.95 : 0.05, legend: {} }; }
      return out;
    } } as unknown as JevClient;
    const r = await checkWrittenAnswer(picky, profile, job, q, "I built Example App as the only engineer. It is an iOS app that many people use. It is live on my site and runs nightly.");
    expect(asked).toHaveLength(3);
    expect(r.holds).toBe(true);
    expect(r.why.join(" ")).toContain("live on my site");
    expect(r.why.join(" ")).not.toContain("only engineer");
  });
});

describe("sentences", () => {
  it("splits an answer into the sentences that say something", () => {
    expect(sentencesOf("I built it. It works well for people. Yes.\nThen I shipped it to everyone.")).toEqual(["It works well for people.", "Then I shipped it to everyone."]);
  });
});
