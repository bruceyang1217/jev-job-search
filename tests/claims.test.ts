import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkWrittenAnswer, isWrittenAnswer } from "../src/answers/claims.js";
import { ProfileSchema } from "../src/profile/schema.js";
import type { JevClient } from "../src/jev/client.js";

const profile = ProfileSchema.parse(JSON.parse(readFileSync(new URL("../data/profile.example.json", import.meta.url), "utf8")));
const job = { company: "Acme", title: "Software Engineer", description: "Acme builds tools for logistics teams." };
const q = "Tell us about an application you built yourself.";
const jev = (noul: number | Error) => ({ decide: async () => { if (noul instanceof Error) throw noul; return { unsupported: { type: "noul", noul, legend: {} } }; } }) as unknown as JevClient;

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
    expect(r.why.join(" ")).toMatch(/profile does not/);
  });
  it("holds an answer it could not check, and checks the code part alone when there is no JEV", async () => {
    expect((await checkWrittenAnswer(jev(new Error("network down")), profile, job, q, clean)).holds).toBe(true);
    expect(await checkWrittenAnswer(undefined, profile, job, q, clean)).toEqual({ holds: false, why: [] });
  });
});
