# Agents

One file per agent. Each agent step is a new Pi Durable conversation owned by the ticket's pipeline
task (`../durable/src/pipeline.ts`), on the model its role's lane picks (`../durable/lanes.json`, by
the agent's file name under `lanes` or `aliases`). The file is the step's first message, followed by
its skills, an Isolation line (worktree, branch, ports) and a Context line. Agents talk only through
files in the ticket's run folder, never to each other, and never to another ticket's agents: each
step's conversation starts empty, and a git hook keeps each agent on its ticket's branch
(`../durable/src/git.ts`). A step that is stopped halfway (a restart, a crash) continues in the same
conversation when the factory runs again.

| Agent | File | Reads | Writes |
|---|---|---|---|
| orchestrator | the pipeline task (code, not an LLM) | tracker, agent outputs | ticket status, comments, worktree, push, PR |
| spec writer | `spec.md` | ticket, comments | `spec.md` (ends with STATUS: READY or NEEDS_INPUT), `spec-report.json` |
| planner | `plan.md` | spec | `plan.md` (AC to test to code), `plan-report.json`, `claims.json` (repos, paths, symbols) |
| test writer | `test.md` | spec, plan | failing tests committed first, `tests.md`, `test-report.json` |
| coder | `code.md` | spec, plan, tests, comments | commits that make the tests pass, or `blocked.md`; `code-report.json` |
| docs writer | `docs.md` (optional) | diff, spec | docs commits, `docs.md`, `docs-report.json` |
| PR summary writer | `pr-summary.md` | commits, diff, spec, reviews | `pr-title.txt`, `pr-body.md` (Summary, Architecture change, Risk, Security analysis, Performance impact, Third-party systems, ...), `pr-summary.json` (structured risk for the merge gate) |
| code reviewer | `review.md` | diff, spec, earlier reviews | `review-N.md` (ends with VERDICT: PASS or FIX), `review-N.comments.json`, `review-report.json` |
| runtime checker | `runtime.md` | diff, spec, plan | `runtime.md` (ends with VERDICT: PASS or FAIL), screenshots under `RUN_DIR/screenshots/`. Only with RUNTIME_CHECK=1 and a UI change |
| fixer | `fix.md` | latest review | commits, `fix-notes.md`, `fix-report.json` |

| coordinator | `coordinate.md` | `failure-N.md` (a failed check, a refused push, a secret the scan found), spec, plan, tests | a fix on the branch, `repair-N.md` (ends with LESSON:), or `blocked.md` |
| judge | `judge.md` | everything, plus the real diff | `judge.json`: criteria met, hallucinations, score, prompt fixes |
| intent checker (base moves) | `intent.md` | spec, plan, base diff, merged HEAD | `intent-N.md` (ends with VERDICT: HOLDS or STALE) |
| integrator (`ff integrate`) | `integrate.md` | conflicted integration worktree, both sides' commits | resolved conflicts and the merge commit (or a clean code fix), never a push |

## Typed handoffs

Every stage writes a small JSON sidecar next to its human Markdown (`durable/src/handoffs.ts` has the
schemas and validation). The pipeline validates the sidecar before it advances, records it on the
ticket (`Ticket.handoffs`, keyed by step name) and shows a one-line summary on the timeline
(`kind: "handoff"`). A malformed or missing sidecar goes back to the same agent once with the exact
fault list, then blocks the ticket with the field names. Existing Markdown parsing stays as the
fallback for older run folders that have no sidecar; `judge.json` keeps its shape and is validated
against the judge schema (best effort, never blocks). The pipeline derives the facts it needs from
the validated handoff when present: the plan's `testCmd` and `repos`, the review's `verdict` and
inline `comments`, and the coder's blocked status.
| retro (`RETRO=1`) | `retro.md` | recent runs, ledger, incidents, lessons, agents/skills | edits to `agents/*.md` / `skills/` committed on a retro branch (factory opens one draft PR) |


Flow: spec -> planner -> (human gate) -> test writer -> coder -> docs -> runtime (UI change, RUNTIME_CHECK=1) -> sync the base -> PR summary -> draft PR -> review <-> fix -> PR summary again -> judge -> ready -> risk-gated auto-merge (AUTO_MERGE=1) or human review. New human PR comments go to the fixer (or the coordinator for a base conflict) in a follow-up step. The coordinator runs between phases when a check the factory runs fails. The checks are a refused push, the secret scan, and VERIFY_CMD after the coder's second try. The phase runs again after its repair.

With `BACKEND_REPOS`, every agent also gets the ticket's backend worktrees in its prompt. Readers read them. Writers commit there on the same branch, only in a repo that plan.md names on its `Repos:` line. The factory pushes them and opens their PRs in the `pr` phase, before the PR in REPO.

Each file starts with a header:

    ---
    name: review
    skills: ponytail-review
    ---

- **Skills:** list skill names in `skills:` (comma separated). Use `set/name` for a skill from one vendored set, for example `superpowers/test-driven-development`. A ticket can add skills with a line `Skills: a, b` in its description. Each skill is looked up in the ticket's repo first (`REPO_SKILL_DIRS`, so a repo's own `review-a` or `tdd` wins), then on `SKILLS_PATH`, copied into the ticket's run folder so a sandboxed agent can read it, and the agent is told to read and follow it. Works the same with every CLI. A missing skill is logged and skipped. Put team skills in `../skills/` so they ship with the factory and the Docker image.
- **Change an agent:** edit its file.
- **Turn off the docs agent:** delete `docs.md`.
- **Change which models an agent uses:** edit `../durable/lanes.json`.
- **Add an agent:** add its file, give it a lane or alias in `../durable/lanes.json`, and add a phase that runs it (`runAgent(task, runtime, context, "<name>", round)`) where it belongs in `../durable/src/pipeline.ts`.
- **Edits take effect at the next step:** a step's prompt is built from its file when the step starts.
- **Live docs (`CONTEXT7=1`):** every step can call the host-side `docs_search` tool (`durable/src/context7.ts`) for current library and API documentation. The tool runs in the factory process, so the API key never reaches the sandbox; its prompt line tells the agent to cite the source URLs and never to put a secret in the query.
