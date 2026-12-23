import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadEnv } from "../src/config.js";

const KEYS = ["JEV_TEST_MODE", "JEV_TEST_ONCE"];
const envFile = (text: string) => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "jev-env-")), ".env");
  writeFileSync(file, text);
  return file;
};

afterEach(() => {
  for (const k of KEYS) delete process.env[k];
});

describe("loadEnv", () => {
  it("says a key on two lines, by name and line, never by value, and keeps the first", () => {
    const said: string[] = [];
    loadEnv(envFile("JEV_TEST_MODE=\n# a comment\nJEV_TEST_ONCE=secret-one\nJEV_TEST_MODE=AUTO\n"), (m) => said.push(m));
    expect(said).toEqual([".env has JEV_TEST_MODE on line 1 and again on line 4. The first one is used. Remove the other."]);
    expect(said.join(" ")).not.toMatch(/AUTO|secret/);
    expect(process.env.JEV_TEST_MODE).toBe("");
    expect(process.env.JEV_TEST_ONCE).toBe("secret-one");
  });
  it("is quiet when every key is on one line", () => {
    const said: string[] = [];
    loadEnv(envFile("JEV_TEST_MODE=AUTO\nJEV_TEST_ONCE=x\n"), (m) => said.push(m));
    expect(said).toEqual([]);
    expect(process.env.JEV_TEST_MODE).toBe("AUTO");
  });
});
