/**
 * The claim check for written form answers, the counterpart of the resume validator. An answer the
 * writer wrote must say nothing about the candidate that the profile does not: no number, name or
 * tool it lacks (code), and no result, reason, use or difficulty it lacks (one typed question to
 * JEV). An answer that fails is held for the person and never goes in the form.
 */
import { CLAIMS } from "../config.js";
import { textClaims } from "../documents/tailor.js";
import { textTools } from "../documents/validate.js";
import type { JevClient } from "../jev/client.js";
import { noul } from "../jev/questions.js";
import type { NoulAnswer } from "../jev/types.js";
import type { Profile } from "../profile/schema.js";

export type AnswerCheck = { holds: boolean; why: string[] };

/** An answer that talks about the profile or the facts instead of answering is the writer's notes leaking into the form. */
const META = /\b(?:my|the) (?:profile|facts|resume data)\b|\bi (?:cannot|can't|do not have|don't have) (?:quote|say|give|claim)\b|\bnot (?:in|part of) (?:my|the) (?:profile|facts)\b|\bas an ai\b/i;

/** The sentences of an answer that say something, one by one. */
export const sentencesOf = (text: string): string[] => text.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter((x) => x.split(/\s+/).length >= CLAIMS.minSentenceWords);

/** True for an answer that is prose about the candidate, not a short value such as a notice period or a date. */
export const isWrittenAnswer = (kind: string, value: string): boolean => (kind === "textarea" || kind === "text") && value.trim().length >= CLAIMS.minChars;

/** What the profile holds about the candidate, as the facts an answer is checked against. */
export function factsOf(profile: Profile): Record<string, unknown> {
  return { summary: profile.summary, facts: profile.facts, experience: profile.experience, projects: profile.projects, skills: profile.skills, publications: profile.publications, education: profile.education, standing_answers: profile.answers };
}

/**
 * Checks one written answer. The code check needs no network. The JEV check runs only when a client is
 * given and the code check passed, and an answer it cannot check is held: not knowing is not a pass.
 */
export async function checkWrittenAnswer(
  jev: JevClient | undefined,
  profile: Profile,
  job: { company: string; title: string; description?: string | null | undefined },
  question: string,
  answer: string,
): Promise<AnswerCheck> {
  const posting = `${job.company} ${job.title} ${job.description ?? ""}`;
  const why = [
    ...textClaims(answer, profile, posting).map((c) => `"${c}" is not in the profile`),
    ...textTools(answer, profile).map((t) => `the tool "${t}" is not in the profile`),
  ];
  if (META.test(answer)) why.push("it talks about the profile instead of answering");
  if (why.length) return { holds: true, why };
  if (!jev) return { holds: false, why: [] };
  const sentences = sentencesOf(answer);
  if (!sentences.length) return { holds: false, why: [] };
  try {
    // Every sentence is its own question: a whole answer that is mostly true hides the one made-up detail.
    const questions = Object.fromEntries(
      sentences.map((x, i) => [
        `s${i}`,
        noul(`Is this sentence unsupported? A statement about the candidate must be in the candidate_facts. A statement about the employer, its product, team or work must be in the posting. Sentence: "${x.slice(0, 400)}"`, {
          true: "It says something about the candidate's own work that the candidate_facts do not contain: a tool, technology or method used in a particular project, where something runs or is published, a result or number, why something was built or done, who uses it or how often, how success was measured, what was hard, or whether something had a spec or help. Or it says something about the employer, its product, team or work that the posting does not say",
          false: "The candidate_facts say it, or it only restates what the question asks, or it says what the employer does, builds or values and the posting says so, or it is interest in the employer or role or a plan taken from the posting, or it is a connector that claims nothing. A sentence that mixes both is false only when each part is supported",
        }),
      ]),
    );
    const posting = (job.description ?? "").slice(0, CLAIMS.postingChars);
    const answers = await jev.decide({ question: question.slice(0, 600), job: { company: job.company, title: job.title }, posting, candidate_facts: factsOf(profile) }, questions, `claims:${job.company}`);
    const bad = sentences.filter((_, i) => ((answers[`s${i}`] as NoulAnswer | undefined)?.noul ?? 1) > CLAIMS.holdAbove);
    return bad.length ? { holds: true, why: bad.slice(0, 3).map((x) => `"${x.slice(0, 70)}" is not in the profile`) } : { holds: false, why: [] };
  } catch (err) {
    return { holds: true, why: [`it could not be checked (${err instanceof Error ? err.message.slice(0, 80) : "error"})`] };
  }
}
