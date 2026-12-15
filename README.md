# software-factory

<img width="2315" height="1313" alt="image" src="https://github.com/user-attachments/assets/a0b5a1d5-e585-4ba0-a899-105e863b22f4" />


Turn a tracker ticket, or a production error, into a reviewed pull request. The factory's core is
built on [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable): every ticket is
a durable task, every agent step is a durable conversation, and all of it lives in one session file.
Kill the process at any moment and the next start continues each ticket where it was, mid agent step.

    Sentry issue ─┐
                  ├─> ticket -> spec -> plan -> (you approve) -> tests (red) -> code (green) -> docs
    sprint task ──┘      -> browser check (UI, RUNTIME_CHECK=1) -> PR summary -> draft PR
                         -> review <-> fix -> PR summary again -> judge -> ready
                         -> risk-gated auto-merge (AUTO_MERGE=1) or human review
                         -> follow-up on new human comments (fixer / coordinator)

It is spec-driven: the spec's numbered acceptance criteria become failing tests before any code
exists, the coder makes them pass, and the reviewer and the judge check every criterion. The factory
never merges. A human merges.

One dashboard shows what needs you:
- **Fix first:** production issues from Sentry, ranked by how much they need a fix. *Fix this* makes a
  ClickUp ticket from the issue (with the latest stack trace) and plans its spec. *Dismiss* hides it
  until Sentry marks it regressed.
- **My sprint:** your tasks in the current ClickUp sprint. *Plan spec* runs the spec writer and the
  planner; you read the spec on the dashboard and *Approve and build* (a note goes to the coder).
- **Factory runs:** every ticket, its steps and models, its spec, plan and reviews, a live view of the
  agent at work, and a box to *steer* it while it runs.
- **Performance:** the factory's CPU, memory, agents, tokens and first-token time, as strip graphs you
  can watch refresh every 1, 5 or 10 seconds.

Needs: Node 22.19 or newer, git 2.31 or newer, gh, Docker (for the sandbox), a ClickUp token, and an
API key for at least one model provider (Anthropic, OpenAI, ...). Sentry is optional.

Ideas taken from:
- [Pi Durable](https://earendil.com/posts/pi-durable/): the runtime. Tasks with checkpoints, conversations owned by tasks, documents committed with them, steering, watches.
- [super-board](https://github.com/EricTechPro/super-board): the board status is the ticket's public state, the orchestrator never writes code, each step is a fresh agent, the reviewer is a separate agent, one worktree per ticket, nothing merges without a gate.
- [jroute](https://github.com/ssk090/jroute): an ordered model chain per role.
- [sandcastle](https://github.com/mattpocock/sandcastle): agents' commands run in a container.
- [fluent](https://github.com/mrinalwadhwa/fluent): the orchestrator runs the checks itself instead of trusting an agent, and records a baseline so failures already on the base branch are not blamed on the coder.
- [conveyor](https://github.com/kidus-tiliksew/conveyor): fail closed when a branch is checked out in two places, and clean up a worktree once its PR is merged.
- [sdlc](https://github.com/bbsnly/sdlc): spec tests are frozen by hash once written, readers may not write, and a pool of parallel workers.
- [Superpowers](https://github.com/obra/superpowers) (obra), [ponytail](https://github.com/dietrichgebert/ponytail) and [mattpocock/skills](https://github.com/mattpocock/skills): skills for the agents.

---

## How it is built: Pi Durable

`ff serve` is one Node process that owns the factory's session, `state/factory.sqlite`, and runs
everything in it. Pi Durable has one owner per session, so the CLI and the dashboard talk to this
process; they never open the file themselves.

| What | As Pi Durable | Code | Example it follows |
|---|---|---|---|
| A ticket's pipeline | one durable task; each stage is a phase that saves a checkpoint | `durable/src/pipeline.ts` | 12-tasks, 13-recovery, 24-child-tasks |
| An agent step | a conversation owned by the pipeline task, created in the same commit as the checkpoint that records it; its prompt is submitted with a request ID | `pipeline.ts` (`startStep`, `awaitStep`) | 03-owned-conversations, 22-subagent-foreground, 23-subagent-background |
| A ticket's state | a session document per ticket, changed in the same commits as the task | `durable/src/docs.ts` | 01-documents, 11-extension-state |
| An agent | the coding tools, the factory's prompt section, and a guard hook | `durable/src/roles.ts` | 15-system-prompt, 27-plan-mode, 28-reviewer, Hooks |
| Where tools run | an environment per step conversation, looked up from its step document | `durable/src/env.ts`, `host.ts` | 29-sandbox-per-conversation, 30-tool-override |
| Model per role, fallback | each step conversation is configured with its role's model | `durable/src/lanes.ts`, `lanes.json` | 07-configuration, 26-coding-agent |
| Your approval | a phase that waits durably and checks for it | `pipeline.ts` (`gate`) | 13-recovery |
| Steering | your message submitted to the running step with `whenBusy: "steer"` | `host.ts` (`steer`) | 20-inbox |
| Live view | the step's agent events streamed to the dashboard; a late viewer gets the current state first | `durable/src/server.ts` | 19-json, 21-late-join |
| Task graph | every live task: pipelines, generations, tool calls, loops | `host.ts` (`graph`) | 24-child-tasks |
| Sentry sync, auto pickup | background tasks that loop on a timer kept in their checkpoint | `durable/src/sentry.ts`, `host.ts` | 13-recovery |
| Restart | reopen the session, install the same extensions, `resume()` | `host.ts` (`Factory.open`) | 06-harness, 31-reload-and-restart |
| Long steps | background compaction keeps a step's context within the model's window | Pi Durable's default policy | 25-compaction |

### What survives a crash
Everything is committed before it is shown. When the process dies (crash, `kill -9`, `docker stop`)
and starts again:
- every ticket continues from its last phase;
- an agent step continues **in the same conversation**: a model turn that was cut off is sent again,
  and a tool call that was cut off is reported to the model as interrupted (the model decides what to
  do, typically to run it again). No step starts over and no second conversation is made;
- commands an agent left running when the process died are ended before anything resumes (each
  agent command records its process group in `runs/<ticket>/exec.pids`).
- the time the factory was off does not count against a running step's `AGENT_TIMEOUT`, so a long outage does not abort it on restart.
- the approval gate keeps waiting; a paused ticket stays paused; the Sentry and pickup loops keep their timers;
- today's model spend is read back from `state/usage.json`.

Effects outside the session are made safe to repeat: ticket statuses and pushes are idempotent, the
PR is looked up before one is created, and comments are recorded before they are posted (a crash in
between loses a comment rather than posting it twice).

---

## The pipeline

The ticket's status in ClickUp shows where it is; the factory's own state is in its session.

| Status (config name) | Meaning | Who moves it |
|---|---|---|
| `S_TODO` | ready to be worked | you |
| `S_WORKING` | the factory works on it | factory |
| `S_SPEC_REVIEW` | spec and plan ready, waiting for you | factory |
| `S_APPROVED` | spec approved, build may start | you (or *Approve* on the dashboard) |
| `S_IN_REVIEW` | PR open, ready for a human (set as soon as the PR exists, again at the end of the run) | factory |
| `S_BLOCKED` | failed or needs answers, reason on the dashboard (and as a comment with `TRACKER_COMMENTS=1`) | factory |

- **Multiplayer dashboard:** `AUTH_MODE=local` (default) keeps the single-user dash token. `AUTH_MODE=users` requires a per-user token (`X-User-Token` or `Authorization: Bearer`, managed with `ff users list|add|remove`, hashed in `USERS_FILE`), with roles `viewer < requester < approver < operator < admin`. Settings, lanes, onboarding, secrets, gc, auto-merge and user listing require admin; approvals need approver; starting/answering/steering need requester; stop/pause/resume/pair/board review need operator. Acting users are recorded in ticket events and `state/audit.jsonl`.
- **Structured answers:** the spec writer can end `STATUS: NEEDS_INPUT` and write `RUN_DIR/questions.json` (2 to 4 options per question, optional `allowOther` and `defaultKey`). The pipeline validates it on the server, stores the questions on the ticket and blocks; the dashboard renders options and an Other field, and `POST /api/tickets/:id/answers` or `ff answer <ticket> <qid> <key|text:...>` records a locked answer (duplicate, unknown id and bad key are refused), writes `RUN_DIR/answers.json` and `answers.md`, audits the actor and wakes the ticket. The next agent prompt includes the answers.
- **Pair mode:** `ff pair <ticket> [start|show|handback [note]|end]` or `POST /api/tickets/:id/pair` pauses the ticket at the next safe point and opens only its worktree and run folder to one visitor (`PAIR_TIMEOUT_MIN`, default 30, idle timeout; stop closes it). Handback writes `RUN_DIR/handoff-N.md` with note, changed files and diff, verifies and pushes human commits through the factory without force, resumes the ticket and sends the handoff into the step conversation. Audited in ticket events and `state/audit.jsonl`.
- **Factory digest:** `ff digest [--from --to --audience engineering|product|sales|support]` or `GET /api/digest` builds a redacted digest of merged/closed work in the period plus blocked/needs-decision items, with Shipped, Docs and enablement, Needs a decision, Blocked and spend sections. Engineering sees technical detail; external audiences keep only user-facing lines. Stored under `state/digests/<from>_<to>_<audience>.md` with a message id JSON; repeated runs do not post twice and empty periods write nothing. Dashboard Digest view included.
- **The coordinator repairs what the checks find:** when a check the factory runs fails on the branch (the push is refused by the repo's pre-push hooks, the secret scan stops the push, VERIFY_CMD still fails after the coder's second try, VERIFY_CMD is killed for memory, or the coder stops with `blocked.md`), the coordinator agent (`agents/coordinate.md`, Sonnet 5.5 first) gets the failure in `failure-N.md`. It reproduces it, finds whether this branch caused it or the base already has it, fixes it on the branch (never by silencing a check or bypassing a hook), proves the fix, and writes `repair-N.md`. Then the phase runs again. At most `MAX_REPAIRS` (default 2) per phase and run; a failure that is not the ticket's (the environment, the base) stops with the coordinator's explanation in `blocked.md`.
- **Lessons (self-improving):** each repair ends with a one-line lesson about the repo. The factory keeps them in `state/lessons.md` (at most 40, no secrets) and puts them into the prompt of every agent that changes code from then on. `ff lessons` prints them; edit or delete a line freely.
- **Pushes, from the sandbox's point of view:** with `SANDBOX=docker` the repo's pre-push hook runs in the ticket's container, where the dependencies were installed (their native binaries are built for it, not for this machine), with the refs on its stdin (`pre-push.log`); then this machine pushes without running the hook a second time. `PRE_PUSH=0` turns the hook off: the factory pushes without it, and the timeline says it was skipped. A failing hook stops the push and goes to the coordinator. `ORIGIN_URL` points the factory's own git (fetch, push, ls-remote) at another URL for origin, such as an SSH host alias with the right key, and leaves the checkout's remote as it is.
- **Only what the ticket needs:** before a push, the files the branch adds or changes are checked: build output, caches, logs, editor and OS files, merge leftovers, factory run-folder files, and a lockfile changed without a package.json stop the push (unless the base already tracks them), and the coordinator takes them out of the unpushed commits, or keeps one on purpose by naming it with a reason in `RUN_DIR/scope-keep.txt`. Files the plan does not name are reported on the timeline, not stopped.
- **No secrets in the PR:** before every push the factory scans everything it would send: the added lines, the added files and the commit messages. It looks for the factory's own secrets by value (every TOKEN, KEY, SECRET or PASSWORD variable) and for well-known token shapes (cloud and git host keys, private keys, connection strings with a password, high-entropy values given to secret names; the noisier patterns skip test files), and for files that hold secrets by nature (`.env`, `*.pem`, `id_rsa`, `credentials.json`). A finding stops the push and goes to the coordinator, which takes the secret out of every unpushed commit. The PR title and body, PR and ticket comments and attachments are redacted before they are posted. The agent guard refuses commands that turn off git hooks (`--no-verify`, `-n`, `HUSKY=0`, `core.hooksPath`) or read secret files (`config.env`, `~/.ssh`, the factory's state). Agents' shells never get the factory's keys, and with `SANDBOX=docker` they see only the worktree, the run folder and the ticket's backend worktrees with their clones.
- **A killed check is not a red base:** when VERIFY_CMD is killed (out of memory, SIGKILL), the factory never treats the base as already failing. The coordinator finds a way to run the same check that fits the sandbox (less parallelism, say) and names it with a `VERIFY:` line; the factory keeps it for this repo in `state/verify.json` when it still runs every script VERIFY_CMD names and cannot pass by itself (`ff doctor` shows it; delete the file to go back). Better still, give Docker more memory (Docker Desktop, Resources) and the sandbox `SANDBOX_ARGS="--memory 8g"`.
- **A stopped sandbox starts again:** when the system kills a ticket's container (out of memory), the next command starts it again (the files are on this machine) and tells the agent. A coder that stopped because a tool failed goes to the coordinator, which finishes its work; a real question about the spec still stops the ticket.
- **Ask for a change at the gate:** in the dashboard's reader, select text in spec.md or plan.md and say what should change. The agent that wrote the file changes it, in its own conversation (no new step): a spec change goes to the spec writer, then the planner updates plan.md to match. The gate takes the changes in order before your approval, the new versions are attached to the ticket again, and every change is in the log.
- **Simplified Technical English (ASD-STE100):** the spec writer and the planner (`STE_ROLES`, default `spec,plan`) write in STE, with [agent-ste](https://github.com/ctotheameron/agent-ste) (MIT). Its rules go into their prompt, a write that breaks a hard rule is blocked with each fault named, and the factory lints spec.md and plan.md after the step: faults left (a write through bash is not gated) go back to the same agent once, and what still fails is logged, not blocked. Code and Mermaid blocks are not checked.
- **Diagrams:** spec.md has a Mermaid diagram of the behaviour the ticket changes, and plan.md one of criteria, tests and files. The dashboard draws them.
- **Spec and plan on the ticket:** when you approve (on the dashboard, with `ff approve`, or by moving the ticket to S_APPROVED), the approved `spec.md` and `plan.md` are attached to the ClickUp ticket as `<ticket>-spec.md` and `<ticket>-plan.md`, once per approval. Without the gate (`SPEC_GATE=0`) they are attached when the plan is done. `TRACKER_ATTACH=0` turns it off.
- **Spec gate (`SPEC_GATE=1`):** after the plan, the pipeline waits. Approve on the dashboard, with `ff approve <ticket> [note]`, or move the ticket to `S_APPROVED`. A note changes `spec.md` and `plan.md` first: the spec writer takes it in, then the planner. Your note and the ticket's comments also go to the coder and override the spec.
- **Auto-approve:** the *Auto-approve spec and plan* switch (on *Factory runs* and *My sprint*) makes the runs you start from the dashboard approve their own spec and plan, so they go from the ticket to the PR without you; *Plan spec* becomes *Run end to end*. The browser keeps the choice. A running ticket has its own *Auto-approve* switch in its panel until the spec is approved: turn it on at the gate and the build starts at once (after any change you asked for); turn it off and the build waits for you. The log says when the spec was approved automatically. `POST /api/tickets/:id/auto-approve {"on": true}` does the same.
- **Needs input:** if the spec writer ends spec.md with `STATUS: NEEDS_INPUT`, its questions are posted and the ticket is blocked. No code is written.

- **Verify gate (`VERIFY_CMD`):** the factory runs it itself, in the ticket's sandbox. A failure on the untouched base branch is run again: only two failures make the base red. After the coder, a failure gets the coder one more fresh session with the failure (`verify-failed.md`). After each fix, a failure goes to the next reviewer as `verify-failed.md`, and the reviewer counts it as a P1. A red base does not hide a new failure: the file then holds the base tail and the branch tail. A failure that the base does not have (a new failing test, for example) is a P1.
- **Frozen tests:** the test writer's tests are frozen by hash, and only the test files are frozen. If the coder, fixer, docs writer or coordinator deletes one, or changes one without naming it with the reason in `test-changes.md`, the ticket is blocked. The factory also runs plan.md's `TEST_CMD` after the test writer. A pass there stops the ticket, because a test that already passes does not prove the spec. The test writer commits every test file.
- **Readers do not write:** the spec writer, planner, reviewer, judge, runtime checker and PR summary writer may write only into the run folder. A tool hook refuses writes into the repo. After their step the factory checks the worktree: a moved HEAD or an uncommitted change stops the ticket.
- **Base sync:** before the PR summary, the factory fetches `origin/BASE` and merges it into the ticket's branch. No rebase, no force push. A conflict goes to the coordinator, and `VERIFY_CMD` runs on the merge.
- **The PR:** the factory opens it as a draft and puts `PR_LABEL` on it (the label is created when the repo does not have it), and assigns it to `PR_ASSIGNEES` (GitHub logins, comma-separated; `@me` is the account `gh` is logged in as). When the assign fails (an unknown login, no access), the ticket's log says why and the run goes on. A PR that already exists for the branch is used, not opened twice, and its assignees are left as they are.
- **Review loop:** each review goes on the PR as one review (a comment, never an approval): `review-N.md` is its body, and the reviewer's `review-N.comments.json` holds up to 5 inline comments, only for a root cause or a bug it verified, or a question about intent. Each starts with its severity (`🔴 issue (blocking):`, `🟡 issue:`, `❓ question:`), and a fix of a few lines comes as a GitHub `suggestion` block the author applies in one click. When GitHub refuses a comment's line (outside the diff), the comments go into the review body instead. The repo's own review skill (`review-a`, for example) sets the checklist. On `VERDICT: PASS` the PR is marked ready; otherwise it stays a draft after `MAX_REVIEW_ROUNDS`.
- **Verdict rules:** the verdict is the last line of `review-N.md`. A P1 or P2 finding in the body makes it FIX, also when the model writes PASS.
- **Work board:** the Board view (sidebar, `GET /api/board`) groups tickets and PR review cards into server-mapped columns (Intake, Planning, Building, Review, Done, Canceled; Triage appears only when that phase exists) with one primary action per card, search/filters/sort saved in localStorage, and live updates through the existing stream. Open PRs are synced on the poll into one review card per PR (title, repo, author, linked ticket, checks, review state); **Review** runs a read-only reviewer step with its own conversation, posts findings as a PR review or comment (fallback into the body when a line is outside the diff), marks a new commit for re-review and caps rounds (`MAX_REVIEW_ROUNDS`). Merged/closed PRs close their card and move the linked work card to Done.
- **Judge (best effort):** the judge has its own lane, so it is not the reviewer's model. It grades the run in `judge.json`: criteria met, hallucinations, and a 1 to 5 score. It posts the score on the PR. A `not_met` criterion or a score below `JUDGE_MIN_SCORE` keeps the PR a draft. The full report is on the ticket. Its prompt suggestions become lessons for the agent they name.
- **PR handoff and risk:** the PR summary writer writes `pr-summary.md` sections (Summary, Architecture change, Changes, Acceptance criteria, Risk, Security analysis, Performance impact, Third-party systems, How to test, Review, Ticket) and the structured `pr-summary.json` (`risk`, `reasons`, `undo`, `changedRepos`, `apiChanges`, `thirdParty`, `screenshots`). The factory combines it with deterministic path rules: auth, migrations, API contracts, money, deletion and infra/secret-adjacent paths floor high risk; a missing or invalid `pr-summary.json` fails safe high. The factory appends a missing `## Risk` section from that report.
- **Screenshots:** the runtime checker saves named images under `RUN_DIR/screenshots/` and lists them in `runtime.md`. After the PR opens, the factory uploads them to the PR's `factory-assets/<pr>` branch (never the PR branch) and appends a `## Screenshots` section with links. When no screenshot exists, the body says `Screenshots: not run` or `Screenshots: missing`; a missing screenshot is not a pass. `ff gc` removes the assets branch when the PR is merged or closed.
- **Follow-up on open PRs:** with `FOLLOW_UP=1` (default), new human comments or reviews on open factory PRs go to the fixer with the spec, plan, review files and diff; a base-branch conflict goes to the coordinator. Fixes run `VERIFY_CMD`, commit, push without force, and reply on the PR. `ticket.followUp` records handled comments/head, rounds and daily spend, so a restart does not repeat work and `FOLLOW_UP_MAX_ROUNDS` / `FOLLOW_UP_BUDGET_USD` cap the loop.
- **Risk-gated auto-merge:** `AUTO_MERGE=0` by default (`AUTO_MERGE_METHOD=merge` or `squash`). When on, the factory merges only if risk is low, the latest review is PASS, the judge score is at least `JUDGE_MIN_SCORE`, `VERIFY_CMD` passed, the pre-push hook passed, the secret scan was clean, the base is synced, CI checks are green, and no human comment asks for changes. It never force pushes and still respects branch protection; a refusal or merge failure is recorded with the reason, commented on the PR, and left for a human. `ff auto-merge off|on|status` switches it at once without a restart.
- **Quality:** `ff scoreboard` and the dashboard's *Quality* page show the numbers of every run. Judge score, criteria met, review rounds to PASS, repairs, failed checks, human comments and human rework are there. So are the cost and the time. Each step records a hash of its prompt, its skills and its lane, so a prompt or model change can be compared. When a PR is merged or closed, the factory reads its review and comment bodies and keeps what people asked for as lessons.
- **A failing model:** after the provider's own retries, the step moves to the next model in its role's lane (a new attempt, e.g. `code-1-2`); when none is left the ticket is blocked. A model that failed is skipped only for the rest of that run. `AGENT_TIMEOUT` bounds each step.
- **Parallel:** up to `MAX_PARALLEL` tickets at once, each in one of `SLOTS` (default 8) cells, and the others wait for a free cell. A ticket at the approval gate or at Select models gives its cell back, so it does not hold the queue.
- **Running a ticket again:**
  - after a stop or a block, the next run continues at the phase where the last one stopped. The step that was cut off runs again as a new try, and finished steps do not run again. `SETUP_CMD` runs again first when the worktree is new or attached again.
  - after a finished run (PR in review), or with `--fresh`, it starts over from the spec. A branch that was already pushed is never rewritten (the factory never force-pushes): the new run gets the next free name, `<branch>-2`, and its own PR.

- **Decision ledger:** every meaningful action is appended to one durable session document in the same commit as the action: approval gate and auto-approve, revisions, steer, pause/resume/stop, per-ticket model choices and settings changes, Jev routing, chosen step models (with model, prompt hash, skills and lane), coordinator repairs and lessons, review verdicts, judge scores, PR open/merge/close and human rework. Records hold actor (`you`, `agent:<role>`, `factory`), kind, decision, summary, evidence links, model and hashes, redacted with `secrets.ts`. `GET /api/decisions` (filters `ticket`, `actor`, `kind`, `model`, `from`, `to`, `q`, paging; `format=jsonl` export), `ff ledger [--ticket ...] [--jsonl]` and the dashboard **Decisions** view search it newest first with detail on click.
- **Agent incidents:** when a PR merges or closes the factory stores the merge commit, merge time, PR URL, branch and changed files on the ticket (`Ticket.human`). During Sentry sync new or regressed issues are matched against merged factory work by exact merge commit/release, stack/culprit file overlapping the PR's changed files, or a PR/revert mention; a link with confidence and the run's model/skills/review/judge line is attached as a suggestion (never auto-blame). A person confirms or dismisses it on the Sentry card; confirming records who/when in the ledger, turns it into a lesson and counts it in Quality (total, per model and per skill). Duplicate syncs do not duplicate the link.
- **Retro loop:** with `RETRO=1`, `ff retro` (or `POST /api/retro`) reads the runs since the last retro that carry a signal (low judge score, repairs, human feedback or rework, confirmed incident, blocked), feeds them and the recent ledger/lessons to the `agents/retro.md` agent in a fresh factory worktree, caps spend by `RETRO_BUDGET_USD` and runs by `RETRO_MAX_RUNS`, secret-scans the diff, and opens one draft PR against the factory repo proposing concrete edits to `agents/*.md` and `skills/` only. Live skills are never edited. When that PR merges, the next pass records before/after quality metrics in `state/retro.json` and the ledger. With nothing to learn it skips without opening a PR.

- **Agent execution and routing:** `durable/tiers.json` (or `TIERS_FILE`) defines low/medium/high model tiers, task types (spec, planning, orchestration, coding, debugging, review, pr-summary, docs) and optional provider near-limit thresholds. Each step routes by role/task type, Jev complexity and consequence, plan file count, repos, AC count and round (planning gets the strong tier, coding starts low and moves up for round 2, debugging medium); `PROVIDER_USAGE` skips a provider at or above its threshold before a step starts. Per-role lanes, per-ticket overrides, fallbacks and the reviewer/judge family rule still apply. Jev is asked again after the plan, and after a failed verify or FIX review, with a tier escalation fallback; steer and a revision request re-escalate. Every choice goes to `route.log`, ticket events and `Ticket.route` (tier, task type, reason).
- **Sub-agents:** for a complex ticket the planner writes `RUN_DIR/task-graph.json`. The factory validates AC coverage, disjoint write paths, acyclic dependencies and a test or done check per task. With `SUBAGENTS=always` (or `auto` when the ticket is complex) a `subtasks` phase runs each task sequentially in the same worktree with a fresh `code` conversation scoped to its owned files and done check; unplanned edits block the ticket and completed siblings survive a retry or restart. Combined diffs go through the normal verify, review and judge.
- **Parallel review lenses:** `REVIEW_LENSES=security,performance,...` (up to 4) runs read-only reviewer conversations in parallel each with a focus; their `review-N-<lens>.md` files merge into one `review-N.md`, deduplicating findings by file and root cause, keeping the highest severity, listing each lens verdict and setting one `VERDICT` (FIX when any P1/P2). Lens steps record model, tokens and cost; a restart keeps the conversations.
- **Per-ticket budget:** spend is rolled up from steps and verify logs (cost, tokens, model time, check time). After the plan the ticket gets an estimate (`Ticket.estimate`, shown at the gate and in the detail panel); `TICKET_BUDGET_USD` sets a default cap and `ff budget <ticket> <usd>` (or the detail panel / `POST /api/tickets/:id/budget`) sets one per ticket. A no-gate or auto-approve run whose estimate does not fit waits at the gate for a person. At the cap the next model request holds, then the ticket pauses with a clear notice while other tickets keep running; raising the budget resumes it.

- **File claims across parallel tickets:** the planner writes `RUN_DIR/claims.json` next to `plan.md` (`{"claims":[{"repo","paths":[...],"symbols":[...]}]}` for every repo the work changes). The factory keeps active claims in a durable session document from plan acceptance until the ticket finishes, stops, blocks or is removed. Overlapping claims (same repo and same path, a path inside another claim's directory/glob, or the same symbol) make the later ticket wait before setup with the overlap on the timeline (`CLAIMS=wait`, default) or proceed with a warning (`CLAIMS=warn`; per ticket with `ff claims <ticket> warn` or `POST /api/tickets/:id/claims`). Shared manifests and lockfiles are ignored. When the coder or fixer commits files outside the plan, the claim is extended and checked against active tickets; an overlap blocks the ticket with the other ticket's name instead of silently editing its area. `GET /api/claims` and the ticket detail show active claims.
- **Base-move revalidation:** every ticket records `baseSha` when its worktree is cut and `checkedBaseSha` after each base sync. A durable base watcher (`BASE_WATCH=1`, `BASE_WATCH_INTERVAL`) fetches `origin/<BASE>`; when it moves, only open tickets whose claims, branch diff or spec/plan mention a changed file (or every ticket when a lockfile/package manifest changed) are revalidated, up to `BASE_REVALIDATE_MAX` per move. Each affected ticket merges `origin/<BASE>` (never rebase or force push), runs `VERIFY_CMD` and the browser check when relevant, then a read-only `agents/intent.md` agent reads the base diff and writes `intent-<n>.md` with `VERDICT: HOLDS` or `STALE`. `HOLDS` pushes the merge quietly and updates `checkedBaseSha`; `STALE`, a conflict or a failing check blocks the ticket with a dashboard notice, the base commit and changed files on `Ticket.baseMoved`, and a PR comment, without pushing. An unrelated base change is ignored. `POST /api/base/revalidate` runs a pass on demand.

- **Warm base (`WARM_SETUP=1`):** after fetching `origin/<BASE>`, the factory runs `SETUP_CMD` once in a clean base worktree/container and snapshots the result under `state/warm/<key>` (`state/warm.json` holds the key: repo, base commit, `SETUP_CMD`, and the hashes of lockfiles and package manifests). Each new ticket worktree is seeded from that snapshot with `cp -cR` on macOS or `cp -a --reflink=auto` on Linux (copy-on-write where the filesystem supports it, otherwise a normal copy; `.git` and the seed marker are never copied), so the ticket's `SETUP_CMD` phase is skipped. A change to the base commit, lockfile, package manifest or `SETUP_CMD` changes the key and rebuilds the seed; a missing, failed or partial seed falls back to the normal `SETUP_CMD` instead of blocking. One snapshot is kept per repo, `ff gc` removes stale or idle snapshots, and `ff doctor` reports whether the current base is warm and fresh. Cache downloads still use `CACHE_VOLUME`.

- **Fresh verifier:** after the coder, the fixer and the base sync, `VERIFY_CMD` runs in a clean temporary worktree at the branch HEAD and a fresh sandbox environment (`SANDBOX=docker`: a new container of `SANDBOX_IMAGE`; `SANDBOX=none`: a clean host worktree), with its own `SETUP_CMD` and the read-only code index. The worker's worktree, uncommitted files, `node_modules` and container are never reused, so a coder cannot make a check pass by changing the test runner or dependencies; only the branch commit is present. The check writes `verify-fresh-<round>.log` (and the usual `verify-<round>.log` copy), its time is recorded on the ticket and shown on the timeline, and the temporary worktree and container are removed afterwards. A fresh `SETUP_CMD` failure blocks the ticket (fail closed, never a pass). The baseline check on `origin/<BASE>` still runs first so a red base is not blamed on the ticket. With `SANDBOX=none` the clean copy avoids the worker's files but does not isolate the host kernel.

- **Integrator (`ff integrate`):** merge the open factory PRs (default label `PR_LABEL`, ready only unless `--include-drafts`, oldest first; `--pr N` selects numbers) one by one into an integration branch (default `integration/factory`; never `BASE`). A worktree is cut or resumed from `origin/<into>` (or `origin/<BASE>` on `--fresh`), a single integration container of `SANDBOX_IMAGE` runs `SETUP_CMD`, then each PR branch is fetched and merged with `--no-ff`. A conflict runs a fresh `agents/integrate.md` agent in that container (lane `integrate`, alias of `coordinate`) with the PR, branch and conflicting files; it must keep both sides and tests and finish the merge, and the factory checks no unmerged files and a clean worktree. After every merged PR, `VERIFY_CMD` runs (`verify-<pr>.log`), the branch is secret-scanned against `origin/<BASE>`, then pushed to `origin/<into>`. A failed check, secret finding or unresolved conflict stops the run without pushing that merge and leaves the worktree and logs under `runs/_integration/<slug>/`; `BASE` is never written. Rerunning resumes from `origin/<into>` and skips PRs already merged (already ancestors).

- **Intake beyond ClickUp:** the dashboard's Factory runs box starts a free-form prompt ticket: prompt text, an optional title, images and files (saved under `runs/<ticket>/attachments/`, named in `ticket.md` and in every step's Context line; the composer says whether the spec and code lane models accept images). Prompt tickets are factory-local (`LOCAL-<n>`), share the whole pipeline (status events, logs, steering, pause, stop, approve, Changes tab) and can also create a ClickUp mirror assigned to you. GitHub issues are a third source: `GITHUB_ISSUES_REPO` (default `GH_REPO` or the GitHub origin) with optional label/assignee filters; an issue is ticket id `GH-<number>` (also `#123` or `owner/repo#123` when it is the configured repo) and its title, body and every comment page go into `ticket.md` and `comments.md`. `ff run GH-12`, `ff spec GH-12`, the My sprint card's GitHub issues table and `ff issues [--mine|--all]` start and list them. With `AUTO_PICKUP=1` and a label or assignee filter, matching open issues start automatically. Write-back is opt-in: `GITHUB_ISSUES_COMMENTS=1` posts the factory's comments (spec, gate, blocked, PR ready), `GITHUB_ISSUES_STATUS_LABEL` adds a label when the run reaches review, and `GITHUB_ISSUES_CLOSE_ON_MERGE=1` closes the issue when its PR merges. ClickUp, Sentry, prompt and GitHub sources stay side by side.
- **Typed handoffs:** every stage writes a small JSON sidecar next to its human Markdown in the run folder (`spec-report.json`, `plan-report.json`, `test-report.json`, `code-report.json`, `docs-report.json`, `review-report.json`, `fix-report.json`; `judge.json` keeps its existing shape). `durable/src/handoffs.ts` holds one schema per stage: triage (actionable, kind, reason), spec (status, repos, AC ids), plan (files, tests, repos, test command), test report, work report (status, summary, files changed, tests added, tests pass), docs, review (verdict, findings, inline comments), fix report, judge and integrate (merged, tests pass, summary). The pipeline validates the sidecar before moving on: a missing or malformed report goes back to the same agent once with the exact fault list, then blocks the ticket with the field names. The validated handoff is stored on the ticket (`Ticket.handoffs`) and summarized on the timeline; the pipeline reads the plan's test command and repos, and the review verdict and inline comments from it instead of regexes where possible. Older run folders with only Markdown still pass through the existing parsers.








The coder and the fixer follow [ponytail](https://github.com/dietrichgebert/ponytail) (vendored in `skills/ponytail/`): the smallest complete change. Tests and code follow [Superpowers](https://github.com/obra/superpowers) (vendored in `skills/superpowers/`): the test writer, the coder and the fixer use `test-driven-development` and `verification-before-completion`, the coder and the fixer `systematic-debugging`, the planner `writing-plans`, and the fixer `receiving-code-review`.

Agents (`agents/*.md`, see `agents/README.md`): spec writer, planner, test writer, coder, docs writer, runtime checker, PR summary writer, code reviewer, fixer, judge. Delete `docs.md` to turn the docs writer off. The runtime checker runs only when `RUNTIME_CHECK=1` and the change touches UI files. Each writes the files its prompt names into the run folder (`runs/<ticket>/`). The pipeline checks them before it moves on.

### Lifecycle, triage and scheduled triggers
- **Lifecycle definition:** the built-in default is today's pipeline (`durable/src/lifecycle.ts`). `LIFECYCLE_FILE` (or `lifecycle.json` in the factory root) can set a phase's label, kind (`resting`, `working`, `terminal`), gate, roles, autonomy (`auto: false` or a condition on source, label, assignee, Jev family/type/consequence/complexity) and outcome transitions with guards, plus source event rules (`issue.arrives`, `issue.closed`, `pr.opened`, `pr.updated`, `pr.merged`, `pr.closed`, `label.changed`, `assignee.changed`) whose actions move a card, start a run, accept triage or notify. Every rule decision is written to the ticket events (`kind: "rule"`). An invalid definition is refused at startup with the field name; a missing file uses the built-in default. The Settings page shows the phases read-only. High Jev `consequence` keeps the spec gate on even when `SPEC_GATE=0`, and a chore family skips triage, the docs writer and the judge.
- **Triage (`TRIAGE=1`):** an optional read-only agent (`agents/triage.md`, lane alias `spec`) runs between the worktree and the spec. It writes `triage.md` with type, risk, areas, questions, size and `STATUS: READY|NEEDS_INPUT`. `NEEDS_INPUT` blocks the ticket and posts the questions. `READY` waits in `waiting_triage` with the triage report on the dashboard (*Accept and plan* or *Close*) and the ticket's `triage.accepted` records who and when; accepting starts the spec but does not approve the plan, which still uses the spec gate. `TRIAGE_AUTO_ACCEPT=1`, `ff run <ticket> --yes` and `ff accept <ticket>` auto/person accept. Triage is skipped for Sentry tickets and chore work.
- **Scheduled triggers:** `TRIGGERS_FILE` lists named triggers with `intervalSeconds` or a five-field `cron`, a `prompt` template, optional repo/base/skills, a `budgetUsd` cap (stored on the ticket and enforced before each phase), a `kind` (`chore` by default skips the docs writer, judge and spec gate when `skipGate`), `maxPerDay` (cap and same-day dedupe) and `enabled`. A durable loop in `ff serve` (checkpointed wake time, survives a restart) runs due triggers; each creates one ticket and runs the pipeline. `ff triggers` lists them, `ff triggers run <name>` and the Settings page *Run* button run one now, and `GET /api/lifecycle` / `POST /api/triggers/:name/run` expose the same.

- **Live docs lookup (Context7):** `CONTEXT7=1` adds a host-side `docs_search` tool to every agent step. Before relying on an uncertain library, framework or platform API signature, an agent can query [Context7](https://context7.com/) Search and cite the source URLs it returns. The factory process makes the request; `CONTEXT7_API_KEY` (optional, keyless requests are rate-limited by IP) stays on the host and never enters a sandbox env, file or argv. Query text is redacted with `secrets.ts` before it leaves the machine (query text does leave the machine), capped per ticket by `CONTEXT7_MAX_QUERIES` (default 5), logged without the key in the ticket events and `runs/<ticket>/docs-queries.log`, and a Context7 error or timeout degrades to no docs without blocking the step. `ff doctor` reports whether Context7 is on and at which endpoint, without spending a query.


### Ticket cells: what keeps tickets apart
| Shared thing | What keeps tickets apart |
|---|---|
| working files | one git worktree per ticket (`worktrees/<ticket>`, branch `{type}/<ticket>/<short-desc>`), cut from the latest `origin/BASE`. Your own checkout is never touched. |
| the repo's `.git` | a `reference-transaction` hook (`runs/<ticket>/git-hooks`, set for agent commands only) refuses any ref change except the ticket's own branch: other tickets' branches, the base branch, new branches, tags and `git stash` (shared by every worktree; only lint-staged's own automatic backup, made and dropped by a pre-commit hook, is allowed). Refusals are logged in `runs/<ticket>/guard.log`. The repo's own hooks still run. |
| git housekeeping | the factory's own fetch, worktree add/remove, push and gc run one at a time. Agents run with `gc.auto=0`. |
| pushing | only the factory pushes, and only the ticket's branch (a tool hook refuses `git push`). |
| agent memory | each step is a new conversation; agents of one ticket share only the run folder. |
| secrets | an agent's shell gets no tokens or API keys (the model is called by the factory, not by the agent). |
| ports, compose projects | each running ticket takes a cell slot: `PORT_BASE` = `CELL_PORT_START + slot × CELL_PORT_SPAN`, `PORT`, and `COMPOSE_PROJECT_NAME=factory-<ticket>`. |
| the machine (`SANDBOX=docker`) | each ticket's agent commands run in its own container of `SANDBOX_IMAGE`, which sees only its worktree, its run folder, the repo's `.git`, and its backend worktrees with their clones (`BACKEND_REPOS`). The container goes when the run ends. With `SANDBOX=none` the commands run on this machine. |
| package downloads (`SANDBOX=docker`) | one volume, `CACHE_VOLUME` (default `factory-cache`), holds them for every ticket's container. Empty means no volume. |

- **Fail closed:** if the ticket's branch is checked out in another folder, the ticket is blocked instead of mixing two runs on one branch.
- **Egress allowlist (`SANDBOX_NETWORK=allowlist`):** each ticket container runs on its own Docker `--internal` network, so it cannot reach the internet, the host LAN, cloud metadata (`169.254.169.254`) or other tickets directly. Its only route out is a shared host-side proxy container (`factory-egress-<hash>`, started from `SANDBOX_IMAGE` with `durable/src/egress-proxy.ts`) attached to that network. `SANDBOX_ALLOWED_DOMAINS` lists the domains allowed (subdomains included, `*.example.com` for subdomains only); without a list, safe package registry and git host defaults apply (npm, PyPI, Maven, Gradle, GitHub over HTTPS). The proxy allows only ports 80 and 443, resolves each hostname once, refuses private/metadata/loopback addresses even if a name resolves to them (DNS rebinding), and never allows direct IP literals. `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and Java proxy options are set in the sandbox; failures to create the network or proxy fail closed. Proxy decisions are in `docker logs factory-egress-<hash>`. `SANDBOX=none` cannot enforce an allowlist and the factory refuses that combination; `SANDBOX_NETWORK=default` keeps today's unrestricted Docker network. `ff doctor` reports the egress mode.
- **Cleanup:** `ff gc` removes a worktree once its PR is merged or closed (and the local branch once merged), or after `GC_DAYS` idle.

### Code index (what the agents search)
Before an agent walks files, it can search the codebase: `ff index search "<what you need>"` answers with `path:line` hits, and the step prompt tells it so. The index is refreshed in the background while tickets run: the repo's own after a worktree is cut (from the checkout, or from `INDEX_REF` such as `origin/main`, read through a hidden snapshot worktree), each ticket's own at every step start.
- **A ticket's index starts as the repo's:** it is seeded from that store once and then follows the worktree, so only the ticket's changes are read, chunked and embedded. A read that finds no ticket index yet falls back to the repo's and says so.
- **Containers see it read-only:** `state/index` is mounted at the same path with `INDEX_DIR` (and `INDEX_SCOPE` for the ticket's own store). Agents search it, never write it; builds and refreshes run outside the sandbox.
- **Offline by default:** the built-in embedder is deterministic feature hashing — no network, no model download. Keyword (BM25) and vector results are fused (reciprocal rank fusion). `INDEX_EMBED=http` points the embedder at any OpenAI-compatible `/embeddings` endpoint (a local Ollama, say). An index built with one embedder is never queried with another: the search says so and falls back to keywords; switching `INDEX_EMBED` re-embeds the store on its next update.
- **The sandbox's own rules:** git's ignore rules decide, binary files and files over `INDEX_MAX_FILE_BYTES` (10 MiB, the cap Cursor's client uses) are skipped, and the secret paths agents may never read (`.env` and friends) never enter it.
- **By hand:** `ff index build|update|status|repos|search|map|bench|clean`; `ff index map` prints the generated code map, `ff index bench` measures a search against reading the whole tree. `INDEX_AUTO=0` turns the background refreshes off.

### Knowledge base and MCP connectors (external context)
- **Knowledge base:** team documents (Markdown and plain text, for example product notes, API docs, ADRs, meeting notes and support rules) live under `INDEX_DIR/knowledge` next to the code index and use the same chunker, embedder and hybrid search. `ff docs add <file> [--id id] [--title title]`, `ff docs update <id> <file>`, `ff docs remove <id>`, `ff docs list`, `ff docs search "<query>"` and `ff docs sync [dir]` manage them; the dashboard's Settings page can import or remove documents too. Search answers with `source#heading` citations and snippets. Content is redacted with `secrets.ts` before it is stored or embedded, secret paths are skipped on folder sync, and `KNOWLEDGE_DIR` (with `KNOWLEDGE_AUTO=1` and `KNOWLEDGE_SYNC_INTERVAL`) mirrors a folder or repo docs directory on a schedule. Ticket containers already mount `INDEX_DIR` read-only at the same path, so agents search it without write access; their prompt tells them to run `ff docs search` and cite sources in `spec.md` and `plan.md` for business rules.
- **MCP connectors:** `MCP=1` with `MCP_SERVERS_FILE` lists allowlisted stdio or HTTP MCP servers (`name`, `transport`, `command`/`url`, `authEnv`, `tool`, `argument`, `args`, `allowedTools`, `readOnly`). Before the spec writer runs, the factory calls the configured read tool once with the ticket keywords on the host, redacts secrets and sensitive JSON fields (tokens, passwords, cookies, credentials), and writes `runs/<ticket>/context/<server>.md` plus an External context section in `ticket.md`; every source and query is logged as a ticket event. Unknown servers and tools outside `allowedTools`, write-like tools on read-only servers, and server errors are refused and skipped (fail closed). Tokens are read from the named host environment variable only: they never enter prompts, ticket files, logs or agent shells. `ff doctor` lists the configured servers and allowed tools. Query text and fetched context leave the machine to the configured server and model provider.

### Repository catalog and cross-repo context
Set `REPOS_FILE=config/repos.json` (and `REPOS_DIR`, default `~/Documents/work`) so the factory knows every Chip1 repository, UI and backend, with its layer, language, purpose and local checkout. The checked-in catalog lists all 21 repos: the thirteen local checkouts, the four from `shared-workflows/config/changelog-services.json` (`chip1-mc1-core`, `chip1-config-server`, `chip1-lambda-authorizer`, `chip1-enrich`) and the four other org repos (`chip1-hub`, `chip1-lineup`, `chip1-chippy`, `chip1-data-experiments`).
- **One hybrid index per repo:** `ff index build --all` builds `state/index/<repoId>` for every catalog checkout and writes `state/index/catalog.json`. `ff index search --all "<query>"` searches the UI and every backend repo together (`--repo <name>` for one, `ff index repos` lists them, `ff index map --repo <name>` prints one repo map). It works read-only inside ticket containers because the catalog uses stored repo IDs, not host paths.
- **Context before the spec:** before the spec writer starts, the factory writes `runs/<ticket>/context.md`: the repository map, hybrid-index hits across the UI and backend repos (code files first), and, with `GRAPH_CONTEXT=1`, one code-review-graph MCP cross-repo search (`CODE_REVIEW_GRAPH_CMD`, default `code-review-graph` on PATH) for callers, tests and cross-repo symbols. If the graph binary or a graph is missing, the ticket carries on with the hybrid index and says so.
- **The spec decides where the change belongs:** the spec writer follows the leads into the code and writes a **Where the change goes** section in `spec.md`: which repository or repositories change (UI, api-hub, a backend service, a shared library, a DB change) and which were checked and need no change. The planner names every changed repo on its `Repos:` line; only those repos get commits and PRs. A task that needs no code change stops in the spec.
- **Every catalog repo as a backend:** `config.env` lists all twenty non-UI repos in `BACKEND_REPOS`, so each ticket has a worktree of every repo and can change whichever repo the spec names.

### Skills
Every agent file starts with a header such as `skills: implement, tdd, ponytail`. A ticket can add skills with a `Skills: a, b` line in its description.
- **Vendored sets:** `skills/superpowers/` ([Superpowers](https://github.com/obra/superpowers)), `skills/ponytail/` ([ponytail](https://github.com/dietrichgebert/ponytail)) and `skills/mattpocock/` ([mattpocock/skills](https://github.com/mattpocock/skills)), all MIT. Each has a SOURCE.md: what was copied, what was left out and why, and how to update it.
- **The repo's own skills win:** the ticket's repo is searched first (`REPO_SKILL_DIRS`: `.claude/skills`, `.agents/skills`, `.codex/skills`, `.cursor/skills`, `.opencode/skills`, then command folders such as `.claude/commands`; single `<name>.md` files count too), then `SKILLS_PATH`.
- **Delivery:** the skill is copied into the run folder (a sandboxed agent can read it) and the agent is told to read and follow it. `runs/<ticket>/skills.log` shows which copy each agent got. Missing skills are logged and skipped; names other than `name` or `set/name` are skipped.

### Models (`durable/lanes.json`)
Each role has an ordered chain of `<provider>/<model>` from pi-ai's catalog, preferred first. An entry without a login (its provider's API key) is skipped; a model that fails a step (after the provider's own retries) moves the step to the next entry. The reviewer does not use the coder's model family, and the judge does not use the reviewer's. Code is never graded by its author or its reviewer. When no other family has a login the step uses the same family and says so in `route.log` (`ff doctor` warns). `runs/<ticket>/route.log` shows what was skipped and why.

With a `TYPESAFE_API_KEY`, [Jev](https://typesafe.ai) reads the ticket once, at fetch, and decides where each chain starts: routine work at the first entry, moderate work at the second, hard or expensive-to-undo work at the third. It never picks a model itself. No key, an error or a timeout starts every chain at the first entry. The answers are a ticket event and a line in `route.log`.

---

## Intake

### Sentry: production issues
Set `SENTRY_AUTH_TOKEN` (a token with `event:read`), `SENTRY_ORG` and optionally `SENTRY_PROJECTS`. `SENTRY_URL` points at a region such as `https://us.sentry.io`, or at a self-hosted Sentry. Every `SENTRY_POLL_INTERVAL` (and on *Sync now*) the factory lists unresolved issues of `SENTRY_ENVIRONMENT` (default `production`; several allowed, comma-separated, e.g. `prod,production`) from the last `SENTRY_PERIOD`. `SENTRY_PROJECTS` takes project ids.
- **Fix first** ranks them: Sentry's priority × level × log(events) × (1 + log(users)) × how recently it was seen, ×1.5 when unhandled.
- **Your decisions are kept:** a sync updates Sentry's fields, never your triage. An issue Sentry no longer lists is shown as resolved. A dismissed issue that Sentry newly marks as regressed comes back.
- **Fix this** creates one ClickUp ticket per issue in `SENTRY_CLICKUP_LIST_ID` (assigned to you, `S_TODO`, tag `sentry`) with the issue, its counts and the latest event's exception and in-app stack, and starts its pipeline: the spec writer finds the root cause, and the test writer reproduces it first.

### ClickUp: your sprint
Set `CLICKUP_SPRINT_FOLDER_ID` (the Sprints folder; the sprint whose dates cover today is used, else the latest started) or `CLICKUP_SPRINT_LIST_ID`. *My sprint* lists every task assigned to you in it, including tasks whose home list is elsewhere, with what the factory did with each. With `AUTO_PICKUP=1` the factory also starts, every `POLL_INTERVAL`, the tickets assigned to you in `S_TODO` (spec) or `S_APPROVED` (build): from the sprint when one is set, else from `CLICKUP_LIST_ID`, else from the whole team. Tickets that are blocked or in review are left alone.

---

## Dashboard (`ff serve`)
`http://127.0.0.1:8090` by default (`DASH_HOST`, `DASH_PORT`).
- **Who may call it:** it listens on loopback only. A request must name an allowed host (no DNS rebinding; `DASH_ALLOWED_HOSTS` adds names), and every action carries the token this start wrote to `state/dash.token` (mode 600), so another web page cannot act through your browser. Listening on another address requires `DASH_PASSWORD` (basic auth).
- **Onboarding:** the *Onboarding* page holds a stepper for ClickUp, Sentry, the repo, model keys, agents and a dry-run check. The page writes `config.env` with mode 600 and never returns a key. Agent files apply to the next step. A repo or tracker change needs a restart of `ff serve`.
- **Timeline:** on top, the run's stages (Received, Spec or Root cause, Approval, Tests, Fix, Pull request in three parts: the PR, the review, the second review, Ready) with the one in progress animated; below, the latest run phase by phase: when each started and how long it took, its agent steps (model, time, tokens, cost), and what happened in it (verify results, review verdicts, the PR, pauses, URLs as links). Each run of the pre-push hook is a row of its own: running, passed, failed, killed, skipped (`PRE_PUSH=0`) or cut off by a restart; click it for `pre-push.log`. The run ends with a card: the PR link, the AI review verdict and the judge's score. Phases still ahead are shown faded.
- **Changes:** the code on the ticket's branch against `origin/<base>`, live while the test writer and the coder work, before anything is pushed: committed and uncommitted edits and new files. On top, the commits and a file list with +/− counts and a small bar (click a file to go to it); below, each file as a unified diff with line numbers, which you can close. Lockfiles, binary files and files too large to send are counted but not shown. It refreshes every 5 s while the tab is open, and redraws only when the diff changed, keeping your scroll and the files you closed. Links: *Open in VS Code* (the worktree), the PR's *Files changed* once there is a PR, and github.dev once the branch is pushed. `GET /api/tickets/:id/changes` gives the same data.
- **Pause, Continue, Stop:** *Pause* holds the ticket: its pipeline waits before its next phase, and its running step finishes the model request and tool call it is in, then waits. *Continue* goes on from there; nothing is lost and paused time does not count toward `AGENT_TIMEOUT`. *Stop* ends the run (*Run again* continues where it stopped). A pause is durable: it survives a restart.
- **Logs:** every event of the ticket, newest first, filtered by level and kind and searchable. Events are committed in the same commit as the change they describe, so the log matches what the factory did, also after a crash. `ff logs <ticket>` prints them.
- **Streamed, not polled:** the server pushes the overview and the open ticket the moment they change (`/api/stream`); the dashboard polls only while the stream is down. An approval, a continue or a free slot wakes the waiting pipeline at once.
- **Live view:** pick a step to see its transcript as it happens, one box per message or tool call, each kind in its own shade: the agent's text, bash (with its output, a time, and a flag on risky commands), reads, writes and edits (an edit shown as a small diff), grep results grouped by file, your steers, model errors.
- **What a step changed:** click a step of the test writer, coder, fixer, docs writer or coordinator: a drawer opens on its diff (the commits it made, and while it runs its uncommitted edits and new files): a file list, line numbers, the changed words marked, live while the step runs. Each step records the commit it started and ended on.
- **What a reviewer wrote:** click a finished review or judge step: the reader opens `review-N.md` or `judge.txt`, with the run's other reviews as tabs.
- **Live preview of the spec and plan:** click a spec or plan step: the reader opens the file, and while the step runs it shows the file as the agent types it (the write call is streamed from the model, argument by argument).
- **Steer:** your message joins the running step after its current tool round.
- **Spend:** today's model spend against the daily budget, in the sidebar and a stat card, and any request waiting for a rate limit.
- **Quality:** the numbers of every run. Judge score, criteria met, review rounds to PASS and repairs are there. So are failed checks, human comments, human rework, cost and time. It shows the same numbers as `ff scoreboard`.
- **Settings:** the model chain of each agent role, with its fallbacks. A change applies to the next step that starts. The page saves it to `durable/lanes.json`.
- **Performance:** a view for CPU, memory, agents, tokens and first-token time, sampled once a second by the server. Four stat cards show this process's CPU (with the machine, load and event loop lag), the running agents, today's tokens and the latest first token. Three strip graphs, long on time and short on value like a torrent client, draw the last five minutes: process and machine CPU, output and input tokens a second, and the first-token time (a gap where there was no request). The chip in the bar says *CPU saturated* or *event loop blocked* when the machine is the bottleneck. Below, the running steps and the last twelve that ended list their model, time, tokens, tokens a second, first-token time and cost. The *Refresh* Select sets 1, 5 or 10 seconds, only this view polls, and the browser keeps the choice. `GET /api/performance` gives the same data.

### Rate limits and the daily budget
Every model request of every agent goes through one throttle (`durable/src/throttle.ts`), per provider (one API key each):
- `RATE_LIMIT_RPM` (default 50): requests a minute. A request over it waits for the window.
- `RATE_LIMIT_TPM` (default 0, no limit): tokens a minute, counted when responses arrive.
- `DAILY_BUDGET_USD` (default 0, no budget): spend per local day, at pi-ai's catalog prices. When it is reached the factory pauses every running ticket (`budget` in the log) and holds their requests; they continue by themselves the next day. To go on today, raise it and restart `ff serve`. Today's spend is kept in `state/usage.json`, so a restart does not reset it.

`ff usage` prints today's spend per provider and the limits; `ff doctor` shows the limits.

## Commands
`ff` is `durable/bin/ff`: link it onto your PATH (see Setup). It sources `config.env`.

    ff serve                   the factory and its dashboard
    ff spec <ticket>           plan the spec, then wait for your approval
    ff run <ticket> [--fresh] [--gate] [--build]
                               the whole pipeline without the spec gate (--gate: with it; --build: from an approved spec)
    ff approve <ticket> [note] approve a spec; the note goes to the coder
    ff steer <ticket> <text>   a message into the ticket's running agent step
    ff stop <ticket>           stop a ticket (worktree and branch stay; ff run continues it)
    ff pause | resume <ticket> hold a running ticket before its next phase and model request | continue it
    ff status | show <ticket>  what every ticket is doing | one ticket's steps
    ff logs <ticket>           everything that happened to a ticket, oldest first
    ff lessons                 what the coordinator learned from failures (state/lessons.md)
    ff usage                   today's model spend, the rate limits, what waits
    ff scoreboard              judge scores, criteria met, reviews to PASS, repairs, cost, time
    ff sentry [sync] | fix <issue id> | sprint
    ff gc [days]               remove worktrees of merged or closed PRs, or idle ones
    ff index <cmd>             the code index agents search: build, update, status, repos, search, map, bench, clean (--all / --repo NAME across the catalog)
    ff doctor                  check tools, repo, base branch, gh, ClickUp, sprint, Sentry, sandbox, models
    ff health                  exit 0 when the factory serves (container healthcheck)
    ff login [KEY]             save a key in config.env (hidden input) and show the model logins
    ff whoami                  your ClickUp user and team ids

A ticket is a key (`CHP-1234`), an id or a URL; with `CLICKUP_ID_PREFIX=CHP`, a bare number (`1234`) too. A ticket ClickUp does not have is refused before it gets a row. A ticket deleted in ClickUp blocks with that reason: *New ClickUp ticket* makes a new one for a Sentry issue (so does *Fix this*); *Remove* (the bin icon on a row; click twice) takes a ticket that is not running off the runs list and deletes the worktree the factory made for it; the ClickUp ticket, the branch and the run folder stay, so running it again picks the branch up.
- `approve`, `steer`, `stop`, `pause`, `resume`, `usage`, `sentry`, `fix`, `sprint` and `health` talk to the serving factory, so `ff serve` must be running.
- `status`, `show`, `logs` and `gc` use the serving factory when there is one, else open the session read-only.
- `run` and `spec` without a serving factory host the run themselves (they also continue any other unfinished ticket) and return when the ticket finishes or waits at the gate.
- `config.env` is read from the repo root, or from `FACTORY_CONFIG` when set.

## Setup (laptop)

    cd durable && npm ci && cd ..          # Pi Durable and pi-ai, pinned by package-lock.json (Docker and CI use npm too; not pnpm or yarn)
    ln -s "$PWD/durable/bin/ff" ~/.local/bin/ff
    cp config.example.env config.env       # the one file for settings and secrets (mode 600)
    ff whoami                              # copy the ClickUp ids into config.env
    ff login ANTHROPIC_API_KEY             # and/or OPENAI_API_KEY, SENTRY_AUTH_TOKEN, ...
    docker build -t software-factory .     # the sandbox image (skip with SANDBOX=none)
    ff doctor
    ff serve                               # then open http://127.0.0.1:8090

Docker and CI run the Node in `.node-version` and the npm it brings (`packageManager` in `durable/package.json`); use the same on a laptop to install what CI tested. `durable/.npmrc` keeps dependencies' install scripts from running and refuses a Node older than `engines`.

Create the tracker statuses named in `config.env`, or map them to existing ones. Then, in `config.env`:
- **Your sprint:** `CLICKUP_SPRINT_FOLDER_ID` (the Sprints folder) or `CLICKUP_SPRINT_LIST_ID`.
- **Sentry:** `SENTRY_ORG`, `SENTRY_PROJECTS`, `SENTRY_CLICKUP_LIST_ID`, and `ff login SENTRY_AUTH_TOKEN`.
- **The repo:** `REPO`, `BASE`, `SETUP_CMD` (e.g. `npm ci`) and `VERIFY_CMD` (e.g. `npm test`).
- **Backend repos:** `BACKEND_REPOS="name=url ..."` and `BACKEND_BASE`. Each ticket gets a worktree of each repo on its own branch. The spec and plan read them, and the plan names the repos it changes on a `Repos:` line. The factory pushes a changed backend repo and opens its draft PR first. `BACKEND_VERIFY_CMD`, when set, runs in the sandbox in that repo before its push. The PR in `REPO` links it under `Depends on:`. Set `REPOS_FILE=config/repos.json` so the UI and every backend repo are indexed and searched together before the spec (`ff index search --all`), and set `GRAPH_CONTEXT=1` for code-review-graph MCP leads.
- **A browser check of UI changes:** `RUNTIME_CHECK=1`. It uses the Chromium in the sandbox image and adds `agents/runtime.md` before the review.
- **A second model provider** (e.g. `ff login OPENAI_API_KEY`), so code is reviewed by another model family.

Every setting, with its default, is in `config.example.env`.

### Your first ticket
1. `ff serve`, and open the dashboard.
2. *My sprint* → *Plan spec* on a task (or *Factory runs* → enter a ticket key → *Plan spec*). The spec writer and the planner run; watch them under *Live*.
3. The ticket shows *spec ready: approve*. Read `spec.md` and `plan.md` in its panel, add a note if needed, and *Approve and build*.
4. Tests, code, docs, the PR and the review loop run. The ticket ends *PR ready* with the PR linked (or *blocked*, with the reason).
5. Review and merge the PR yourself. `ff gc` later removes its worktree.

## Setup (server, EC2 or any Docker host)

    git clone <this repo> && cd software-factory
    sudo mkdir -p /srv/factory
    sudo cp config.example.env /srv/factory/config.env   # fill it in, plus GH_TOKEN, GH_REPO and DASH_PASSWORD
    docker compose up -d --build
    docker compose exec factory ff doctor
    ssh -L 8090:127.0.0.1:8090 <server>                  # the dashboard, on your machine

`docker stop` closes the session; every ticket continues from its checkpoint when the container starts again.

## Where things live
| Path | What |
|---|---|
| `config.env` | settings and secrets (gitignored, mode 600) |
| `config/repos.json` | the repository catalog: every UI and backend repo with layer, language, purpose and checkout path (`REPOS_FILE`) |
| `state/factory.sqlite` | the Pi Durable session: every ticket, task, conversation and document |
| `state/factory.pid`, `state/dash.url`, `state/dash.token` | the serving factory: its pid (one owner), its address, this start's token |
| `state/usage.json` | today's model spend, per provider (the daily budget) |
| `state/lessons.md` | lessons from repaired failures, read by the agents that change code |
| `state/index/<repo>/` | the code index: the Merkle manifest, chunks and vectors (a ticket's own store is `<repo>-<scope>`, seeded from it) |
| `state/index/catalog.json` | the index catalog: repo name, layer, language, purpose and repoId, readable inside containers |
| `runs/<ticket>/` | the run folder agents share: `ticket.md`, `comments.md`, `context.md`, `spec.md`, `plan.md`, `tests.md`, `review-N.md`, `review-N.comments.json`, `judge.json`, `pre-push.log`, `verify-N.log`, `failure-N.md`, `repair-N.md`, `route.log`, `skills.log`, `guard.log`, `git-hooks/`, `skills/` |
| `worktrees/<ticket>/` | the ticket's git worktree |
| `agents/*.md` | the agents' prompts |
| `durable/lanes.json` | which model each role runs on |
| `skills/` | vendored skills |

`DATA_DIR` moves `state/`, `runs/` and `worktrees/` elsewhere (the server keeps them in `/srv/factory`).

### The code (`durable/`)
| File | What |
|---|---|
| `src/cli.ts` | `ff`: the commands; `ff serve` starts the host and the server |
| `src/host.ts` | the host: opens the session, installs the extensions, resumes; start, approve, stop, pause, resume, steer, Fix this, gc; pauses tickets when the budget is spent |
| `src/pipeline.ts` | the ticket pipeline task: its phases, agent steps, checks and effects |
| `src/roles.ts`, `src/skills.ts` | the agents: prompt, skills, guard hook |
| `src/env.ts`, `src/git.ts` | where agent commands run (this machine or a container), worktrees, the ticket guard |
| `src/docs.ts` | the documents: tickets (with their events), step identity, the Sentry inbox |
| `src/lanes.ts` | model choice per role |
| `src/repos.ts` | the `REPOS_FILE` repository catalog: validation, local paths, repo map line |
| `src/context.ts`, `src/graph.ts` | the pre-spec context pack: hybrid-index hits across the catalog and the code-review-graph MCP client (`context.md`) |
| `src/secrets.ts` | the secret scan before every push, and redaction of what the factory posts |
| `src/lessons.ts` | lessons the coordinator learns from failures, for the agents that change code |
| `src/index/` | the code index: the walk (gitignore, binary, size, secret paths), the Merkle manifest, chunking, embedders, search, the store, the sync engine and the multi-repo catalog; `ff index` |
| `src/ste.ts` | Simplified Technical English for STE_ROLES: the prompt rules, the write gate, the file check (agent-ste) |
| `src/throttle.ts` | every model request: rate limits per provider, the daily budget, paused tickets' requests |
| `src/tracker.ts`, `src/github.ts`, `src/sentry.ts`, `src/http.ts` | ClickUp, GitHub (`gh`), Sentry |
| `src/server.ts`, `src/metrics.ts`, `dashboard/index.html` | the dashboard and its API, and the one-second performance samples; `dashboard/DESIGN.md` is its design guide (shadcn/ui tokens and components) |
| `test/` | the tests and their fakes (`support.ts`) |

## Troubleshooting
- **Start with `ff doctor`.** Every FAIL line names what to fix.
- **"origin has no branch BASE":** `git ls-remote origin` failed: check the remote, your SSH key or `GH_TOKEN`, and `BASE`.
- **"another factory owns state/factory.sqlite":** one `ff serve` per data folder. Use `ff status`, or stop the other one.
- **"no model left for the ... agent":** no model in that role's lane has a login (`ff login`), or every one failed this run; see `runs/<ticket>/route.log`.
- **A blocked ticket:** the reason is on the dashboard and in `ff show <ticket>`. Fix the cause, then *Run again* (it continues where it stopped) or *Start fresh*.
- **The dashboard says "missing or wrong X-Factory-Token":** the factory restarted; reload the page.
- **Docker sandbox:** `docker build -t software-factory .` after pulling changes; a running ticket's container is `factory-<ticket>`.
- **`ff gc` cannot delete a worktree (permission denied):** on a Linux host the agents' files are root-owned (see Known limits); `sudo rm -rf worktrees/<ticket>`, then `git worktree prune`.

## Tests

    cd durable && npm run check && npm test
    # with Docker: the whole pipeline in the docker sandbox
    docker build -t software-factory . && cd durable && SF_DOCKER_PIPELINE=1 SANDBOX_TEST_IMAGE=software-factory npm test

No network: a scratch repo with an origin, a fake tracker and git host, and pi-ai's faux model playing every agent from its prompt (`durable/test/support.ts`). They cover the whole pipeline to a reviewed PR; the gate and your note; a restart mid tool call (the same conversation continues and hears its call was interrupted); `kill -9` of the factory mid step (it continues, and the command it left running is ended); frozen tests; the verify gate's second try; steering; stopping; pausing mid-step (the step's next request waits, its paused time is not its own) and the timeline it leaves; the daily budget pausing tickets; the throttle's rate windows, budget ledger and holds; the reviewer's family rule; Sentry paging, merging, ranking and *Fix this*; the sprint; a failing model moving to the next one; running a ticket again after a stop and after a finished run; the dashboard's host, token and password rules and its API; and, with Docker, the sandbox container (variables, no host secrets, killing a process group, reaping) and a ticket container's `ff index search` against the read-only index mount. The code index has its own suite: the Merkle tree, the chunker's line ranges, what the walk skips (ignored, binary, oversized, secret), the delta update, search and its filters, the ticket's seeded scope, and `INDEX_REF` through a snapshot. The context suite covers the repo catalog, multi-repo index build/search, the code-review-graph MCP client with a fake server, and `context.md`. CI also builds the image and runs a whole pipeline in the docker sandbox (`SF_DOCKER_PIPELINE=1`).

## Roadmap
Built: Jev reads the ticket at fetch and decides where each model chain starts. Not built: agents that choose their skills from Superpowers and mattpocock/skills, routing by the spec and the plan, quota before a step, and the Changes tab's side-by-side view. See [ROADMAP.md](ROADMAP.md).

## Known limits
- **Pi Durable is experimental:** its API may change between releases. Versions are pinned in `durable/package-lock.json`; upgrade on purpose and run the tests.
- **Models through API keys:** agents run on pi-ai with providers' API keys (metered), not through agent CLIs or their subscription quotas. Spend is counted at pi-ai's catalog prices, so the budget is close to, not exactly, your bill.
- **Tracker:** ClickUp only. **Git host:** GitHub only, through `gh`.
- **One process per session:** run one `ff serve` per data folder (it refuses a second one).
- **`SANDBOX=none`:** file tools are confined to the worktree and run folder, but an agent's shell can read the rest of the machine, and network egress cannot be restricted (allowlist mode refuses it). Use docker for untrusted tickets.
- **`SANDBOX=docker` on Linux, as a non-root user:** agent commands run as root in their containers, so the files they write into the shared mounts — their edits, the dependencies `SETUP_CMD` installed, the git objects of their commits — are owned by root on this machine. Runs work (the factory reads those files and pushes them), but `ff gc` cannot delete such a worktree: `sudo rm -rf worktrees/<ticket>`, then `git worktree prune`. Docker Desktop (macOS, Windows) maps file ownership to your user, so this does not happen there.
