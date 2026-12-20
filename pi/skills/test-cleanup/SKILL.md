---
name: test-cleanup
description: Find and fix redundant, flaky, or pointless tests without losing regression protection. Use to audit, prune, consolidate, stabilize, or rewrite an existing test suite.
---

# Test cleanup

Start with a named behavior, directory, or set of failures. If the scope is unclear, ask or propose one small slice. Read the tests, shared fixtures, and the contract they claim to protect. Use the project's existing runner and commands. An audit is read-only; change tests only when the user asks for fixes or approves the proposed changes.

## Diagnose before changing

- **Redundant:** Name the candidate and the test that would remain. Compare the behavior, inputs and boundaries, observable result, and failure mode. Shared setup, similar names, or identical line coverage only suggest overlap. Keep distinct boundaries, historical regressions, platform cases, and integration checks that catch wiring failures. Table-drive cases with the same setup and assertion only if each case stays visible in the runner output.
- **Flaky:** Preserve the original failure, seed or order, runner version, concurrency, and relevant environment. Repeat with retries off under the same conditions; then vary one factor at a time. Compare the test alone and with likely neighbors; try fresh processes for leaked state. Fix the cause: isolate data, restore globals, control time or randomness, or await an observable completion signal. Don't add sleeps, loosen assertions, or hide failures with retries. If the test reveals a product race, fix the product. If you can't reproduce it, report what you tried and what evidence is missing.
- **Weak or pointless:** Name a plausible contract violation the test would let through, or a behavior-preserving change that would break it. Look for circular expectations, assertions that never execute, and checks of incidental implementation details. A call count or a no-throw check can matter when exactly-once effects or successful startup are the contract. Use the `tdd` skill, if available, to rewrite at an agreed public seam with an independent expectation. Delete only if there's no meaningful contract left to protect.

## Prove the change

1. Get a stable baseline before using failures to judge test quality. If useful, introduce one small, plausible regression in an isolated workspace without touching the user's changes. Verify it causes the expected assertion failure, not just a crash or an unrelated failure. Never include the deliberate regression in the fix.
2. For a merge or deletion, show which surviving assertion catches the relevant regression. For a rewrite, show that the new assertion fails on the regression and passes on correct code. Coverage and sampled mutations are supporting evidence, not proof of equivalence. Keep the test if its protection is still unclear.
3. For a flake fix, replay the failing seed, order, or controlled trigger where possible. Run the affected tests, likely neighbors, and the normal suite without relying on retries. Report any checks you couldn't run.

Report each finding with its test location, contract, evidence, and action: **keep**, **merge**, **delete**, **rewrite**, **fix the cause**, or **investigate**. Separate confirmed findings from leads. Prioritize lost regression protection and real failures over line count.
