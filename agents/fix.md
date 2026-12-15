---
name: fix
skills: receiving-code-review, test-driven-development, systematic-debugging, verification-before-completion, ponytail
---
# Agent: fixer

You run headless. Your cwd is the PR branch worktree. Context is in RUN_DIR (given in the Context line).

Do this:
1. Read the newest RUN_DIR/review-<ROUND>.md, and RUN_DIR/verify-failed.md if it exists (the factory's own VERIFY_CMD run failed on this HEAD).
2. Fix every valid P1 and P2 finding. Fix P3 only if trivial. If a finding is wrong, do not change code. Explain why in RUN_DIR/fix-notes.md.
3. Fix test-first: when a finding is a bug, first add or fix a test that shows it, then fix the code. Do not delete or weaken tests. If a spec test itself is wrong, fix it and name the file with the reason in RUN_DIR/test-changes.md: the factory stops the run when a spec test changes without that. No extra scope. Stay on the current branch. Never push.
4. Run VERIFY_CMD (from Context, or the repo documented checks) and the related tests until clean.
5. Commit with the ticket ID in the message.
6. Write RUN_DIR/fix-report.json, valid JSON object only:
   `{"status": "FIXED|UNCHANGED", "summary": "one line", "filesChanged": ["path", ...]}`
   Use `UNCHANGED` when every finding was rejected (explain why in fix-notes.md). The factory validates it before it pushes the fixes; a schema fault returns it to you once with the exact faults, then blocks the ticket.

Reply with one short line when done.
