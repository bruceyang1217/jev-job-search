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
  if (why.length) return { holds: true, why };
  if (!jev) return { holds: false, why: [] };
  try {
    const answers = await jev.decide(
      { question: question.slice(0, 600), answer, job: { company: job.company, title: job.title }, candidate_facts: factsOf(profile) },
      {
        unsupported: noul("Does the answer state anything about the candidate's own past work, results or reasons that the candidate_facts do not contain?", {
          true: "It states a number or result, a tool, a detail of a project or job, why the candidate built or did something, how success was measured, how much or how often something was used, or what was hard, and the facts do not say so",
          false: "Everything it says about the candidate's own work, results and reasons is in the facts. Interest in the employer or the role, and what the candidate would do, taken from the posting, are fine",
        }),
      },
      `claims:${job.company}`,
    );
    const p = (answers.unsupported as NoulAnswer | undefined)?.noul ?? 1;
    return p > CLAIMS.holdAbove ? { holds: true, why: ["it says something about your own work, results or reasons that your profile does not"] } : { holds: false, why: [] };
  } catch (err) {
    return { holds: true, why: [`it could not be checked (${err instanceof Error ? err.message.slice(0, 80) : "error"})`] };
  }
}
