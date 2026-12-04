# Codex agent instructions

Use this file as the first source of truth when running Codex or other coding agents on this repository.

## Golden rule - no compromise (user instruction, 2026-12-04)

A verification harness and forensic code analysis MUST be in place and actually exercised BEFORE any automation task on this repository is considered done - not just reviewed by reading the code. This came directly from a real production bug: `allPartnerNamesPresent` in `scripts/lib/matching.mjs` is vacuously true for a single-player (no-partner) booking, so the single-ball completion check could report "Booking details appear complete" without the member's own name ever actually appearing on the page (fixed in PR #20). That bug sat undetected because nothing independently checked the live site against the script's own self-reported success.

Concretely, before reporting any fix or new automation as working:

1. Prove it against the real system, not just the log the automation produces about itself. For this repo: dispatch `book-wrexham-custom.yml` (DRY_RUN for a safe proof, DRY_RUN=false only when a real live test is genuinely needed and authorized) and/or `diary-diagnostics-run-once.yml`, then independently read the resulting grid/page data - do not trust "appears complete" or similar self-reported success text alone.
2. Respect the site's real release rule when picking a test date: tee times release exactly 7 days in advance, at 19:00 London, and only from 19:00 - a test date beyond today+6 (or today+7 before 19:00 today) will show zero slots because it hasn't released yet, which is not a bug.
3. Re-run `npm run check` and `node --test test/*.test.mjs` after any change.
4. State plainly what was actually verified end-to-end versus what was only reviewed by reading the code - these are not the same thing, and conflating them is exactly how the bug above went unnoticed.

This rule overrides "do one investigation pass before editing" below when the two conflict: a forensic, verified check comes first, even if it costs more than a single pass.

**Gate on every push to `main`, with no exception:** before any commit reaches `main` (directly, or by merging a PR), forensic code debugging must already have happened - not just a syntax check. That means: read the actual diff line by line against the specific failure or requirement it addresses; trace every branch the change touches (including the "it did nothing / returned early / was vacuously true" branch, which is exactly what let the PR #20 bug through unnoticed for months); confirm `npm run check` and `node --test test/*.test.mjs` pass; and, for anything that changes booking/verification logic, run the live proof in rule 1 above first. A push to `main` that skipped this is a rule violation, full stop - "it looks right" is not forensic debugging.

## Goal

Keep agent work small, auditable, and cheap. Prefer one focused investigation or patch per run instead of broad repo-wide exploration.

## Project summary

This repository automates Wrexham Golf Club tee-time booking using GitHub Actions, Node.js, and Playwright.

Core behaviour:

- Scheduled workflows start before the 19:00 booking release window.
- The script logs in at the configured `LOGIN_AT` time.
- It waits until 19:00 when `WAIT_FOR_1900=true`.
- It books configured target tee times and player counts.
- It uploads screenshots, page JSON, and logs as artifacts.
- It must stop rather than bypassing CAPTCHA, MFA, security checks, payment screens, or unexpected pages.

## Cost-control rules for Codex

1. Do not inspect the whole repo unless explicitly asked.
2. Start with the specific file, line range, log excerpt, screenshot, or artifact named in the prompt.
3. Do one investigation pass before editing if the failure is unclear.
4. Prefer minimal diffs over rewrites.
5. Preserve existing environment variable names unless the user asks to change them.
6. Preserve dry-run behaviour.
7. Preserve booking-window protections.
8. Preserve screenshots and diagnostics around failures.
9. Do not hardcode one-off tee times into permanent scheduled workflows.
10. After changes, run only the smallest relevant checks first.

## Standard checks

Use these checks before committing JavaScript or workflow edits:

```bash
node --check scripts/book-tee.mjs
git diff --check
```

When workflow YAML changes are made, visually inspect the edited workflow for:

- valid action major versions,
- valid indentation,
- expected cron time in UTC,
- expected London-time comments,
- correct `DRY_RUN` default,
- correct artifact upload path.

## Preferred Codex prompt shape

Use this structure when asking Codex for help:

```text
Repository: Wrexham-golf-club-Tee-booking

Task: <one precise task>

Relevant files:
- <file path and line range>

Evidence:
- <paste short log excerpt or describe screenshot/artifact>

Rules:
- Do not inspect unrelated files unless needed.
- Preserve dry-run behaviour.
- Preserve booking-window protections.
- Make the smallest safe diff.
- Run node --check scripts/book-tee.mjs and git diff --check.
```

## When to ask for more evidence

If a booking issue cannot be reproduced from the code alone, request the latest GitHub Actions artifact ZIP or these files from it:

- `run.log`
- the last screenshot before failure,
- page JSON near the failure point,
- any `*-diagnostics.*` files.

## Sensitive data

Never ask the user to paste GitHub tokens, IntelligentGolf member IDs, PINs, cookies, or session values into chat. Use GitHub Actions secrets for credentials.
