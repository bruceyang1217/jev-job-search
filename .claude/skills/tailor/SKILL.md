---
name: tailor
description: Write a resume, and optionally a cover letter, for one or more queued jobs from the user's profile. Use when the user says /tailor, "tailor my resume for this job", "write a cover letter for", or wants the application to carry a resume written for the posting. Every claim is checked against the profile before the PDF is made.
model: claude-sonnet-5-5
effort: high
---

# /tailor: a resume and a cover letter written for one job

The CLI does the writing. Run from the repo root:

```
npx jev tailor <job id> [<job id> ...] [--cover] [--fresh] [--open]
```

It asks the writer to read the posting (required and preferred
qualifications), then write a one-page resume (and, with `--cover`, a
one-page cover letter) from the profile: skills and projects reordered for
the posting, bullets rewritten for clarity with no new number, tool or
outcome. A reply that is not the JSON shape asked for is sent back with the
error (`DOCUMENTS.schemaRetries`). The PDF is printed by the runner's own
Chrome and then checked by the ResumeValidator (`src/documents/validate.ts`):
facts against the profile (numbers, tools in any case, employers, titles,
projects), name, contact, education and dates, that the PDF exists and its
text can be read back, the sections, the page limit, that no line was
clipped, and that it is this job's file. Everything is kept in
`documents/tailored/<Company>_<Role>_<job id>/`: `resume.pdf`, `resume.md`,
`jd.txt`, `validation.json`, `metadata.json` (job, posting and profile
fingerprints, writer, validation result, the PDF's SHA-256), `tailored.json`.

A job id comes from `queue` or `log`. A resume that fails validation is kept
on disk with its report and never used: the job is set aside as
`REVIEW_REQUIRED`. Fix the profile with `/profile` if a claim is true, and
run again with `--fresh`. A changed posting or profile writes a new one by
itself. The master resume is never written over.

## Using the documents in an application

- Every `apply` writes and validates the resume for each job before its form
  is opened, and attaches that one. `--plain` sends the profile's own resume
  file instead. A tailored resume that cannot be written is never replaced
  by the master one: the job goes to the person as `REVIEW_REQUIRED`.
- In REVIEW mode (the default) a form is sent only after the person approved
  the exact file: `npx jev review` lists them, `npx jev review <id> --approve`
  or `--reject` decides, and the dashboard's Resume review screen does the
  same. A rejected resume is never sent, in any mode.
- `apply --cover` also writes a cover letter wherever a form has a box for
  one, and uploads it or pastes it. Without `--cover`, a form that requires a
  cover letter is still skipped, as the profile says.
- `coverLetter: "when_asked"` in `data/profile.json` makes every `apply`
  behave as if `--cover` was given.

## Templates

The PDFs come from the template in use: the stock one, or one the user
registered with `npx jev templates --add <folder> --name <name>` and chose
with `--use <name>`. `npx jev templates` lists them. A template is a folder
with `resume.html` and `cover.html` in the small placeholder language the
README's "Custom resume and cover letter templates" section describes.
Registering runs a test print; a template that fails is not kept.

## What you check before the user sends anything

Open `resume.md` and the cover letter text and read them. The rule is the
project's: nothing about the candidate that the profile does not say. If a
sentence reads as a stretch, tell the user which one and run again with
`--fresh` after the profile is fixed. Never edit the PDF or the JSON by
hand to get a claim in.
