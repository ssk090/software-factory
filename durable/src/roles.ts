// The agents (examples 15-system-prompt, 27-plan-mode, 28-reviewer, and the Hooks section): every
// step conversation runs the coding tools with the factory's preamble and a guard hook. The role's
// instructions are the prompt itself, built from agents/<role>.md, its skills, and the Isolation and Context lines.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineExtension, hook, section, ToolTask } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { backendsDir } from "./backends.ts";
import { StepDoc } from "./docs.ts";
import { inside } from "./env.ts";
import { type CatalogRepo, repoMap } from "./repos.ts";
import { deliverSkills, readAgentFile, stepSkills } from "./skills.ts";
import { steBlock, stePrompt, steRoles } from "./ste.ts";

/** Agents that only read the repo: they write only into the run folder, and must not commit. */
export const READERS = new Set(["spec", "plan", "triage", "review", "judge", "runtime", "pr-summary", "intent"]);

const FILE_TOOLS = new Set(["read", "write", "edit"]);
/** Only the factory pushes, and only to the ticket's branch. */
const GIT_PUSH = /\bgit\b(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+push\b/;
/** The repo's git hooks are its checks: no agent turns them off. */
export const HOOK_BYPASS = /--no-verify\b|\b(?:HUSKY|LEFTHOOK)=0\b|\bSKIP_SIMPLE_GIT_HOOKS=1\b|\bcore\.hooksPath\b|\bgit\s+commit\b[^|;&\n]*\s-[a-zA-Z]*n[a-zA-Z]*(?=\s|$)/;
/** Files that hold the factory's or the machine's secrets (and the chip1 dev sign-in's QA account, ~/.chip1/qa-auth.json): no agent reads them. */
export const SECRET_PATHS = /(?:^|[\s"'=:/])(?:config\.env|\.ssh\/|\.aws\/credentials|\.netrc|\.git-credentials|dash\.token|factory\.sqlite|\.docker\/config\.json|\.config\/gh\/hosts\.yml|\.chip1(?![\w.-])|qa-auth\.json)/;

/**
 * Where a step's file tools may go. Every step reads the worktree, RUN_DIR and its backend worktrees.
 * A reader writes only into RUN_DIR. A writer also writes the worktree and its backend worktrees.
 */
export function fileRoots(role: string, worktree: string, run: string, writes: boolean): string[] {
	return writes && READERS.has(role) ? [run] : [worktree, run, backendsDir(worktree)];
}

/**
 * The guard (a beforeTool hook): file tools stay inside the ticket's worktree and run folder (after
 * resolving symlinks), readers write only into the run folder, and no agent pushes. A role in
 * STE_ROLES cannot write prose that breaks a hard Simplified Technical English rule (ste.ts). No agent
 * turns off git hooks or reads a file that holds secrets (bash). Git refs
 * are guarded separately by the ticket's reference-transaction hook (git.ts).
 */
export const FactoryAgent = defineExtension({
	name: "factory-agent",
	sections: [
		section(
			"preamble",
			() =>
				"You are an agent of the software factory. You run headless: nobody answers questions during the run. Follow the instructions in the first message. A message that starts with \"Steer from the person watching this run\" comes from the human watching: follow it.",
			{ tag: false },
		),
		section("cwd", (input) => input.env?.cwd),
	],
	hooks: [
		hook(ToolTask, {
			beforeTool: async (call, api, context) => {
				const step = await api.snapshot(StepDoc, api.conversationId, context);
				if (step === undefined || step.worktree === "") return { block: "This conversation is not a factory step." };
				const args = call.arguments as Record<string, unknown>;
				if (call.name === "bash") {
					const command = typeof args.command === "string" ? args.command : "";
					if (GIT_PUSH.test(command)) return { block: "Only the factory pushes. Commit on your branch; the factory pushes it." };
					if (HOOK_BYPASS.test(command)) return { block: "Do not turn off the repo's git hooks (--no-verify, -n, HUSKY=0, core.hooksPath): they are its checks. Fix what they report." };
					if (SECRET_PATHS.test(command)) return { block: "That file holds secrets. Agents never read it." };
					return undefined;
				}
				if (!FILE_TOOLS.has(call.name)) return undefined;
				const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
				if (path === "") return undefined; // the tool rejects it itself
				const writes = call.name !== "read";
				const roots = fileRoots(step.role, step.worktree, step.run, writes);
				if (await inside(path, step.worktree, roots)) {
					const faults = writes && steRoles().has(step.role) ? steBlock(call.name, args, path) : undefined;
					return faults === undefined ? undefined : { block: faults };
				}
				return {
					block: writes && READERS.has(step.role)
						? `The ${step.role} agent writes only into RUN_DIR (${step.run}), never into the repo.`
						: `Outside this ticket: use only the worktree (${step.worktree}), its backend repos (${backendsDir(step.worktree)}) and RUN_DIR (${step.run}).`,
				};
			},
		}),
	],
});

export const STEP_EXTENSIONS = [CodingTools, FactoryAgent];

/** The step's first message: agents/<role>.md, its skills, then the Isolation and Context lines. */
export async function buildPrompt(options: {
	here: string;
	role: string;
	round: number;
	cid: string;
	branch: string;
	base: string;
	run: string;
	worktree: string;
	pr: string | null;
	verifyCmd: string;
	portBase: number;
	portSpan: number;
	repoSkillDirs: readonly string[];
	skillsPath: readonly string[];
	/** Lessons from earlier failures for this role (lessons.ts), or "". */
	lessons?: string;
	/** The code index is on (INDEX_AUTO): tell the agent how to search it. */
	index?: boolean;
	/** Prompt ticket attachments saved under RUN_DIR/attachments/. */
	attachments?: readonly { name: string; path: string; kind: string }[];
	/** Knowledge base documents exist under INDEX_DIR. */
	knowledge?: boolean;
	/** MCP connectors are enabled and configured. */
	mcp?: boolean;
	/** CONTEXT7=1: the host-side docs_search tool is available. */
	context7?: boolean;
	/** The ticket's backend worktrees (BACKEND_REPOS), and the branch they were cut from. */
	backends?: readonly { name: string; path: string; base?: string }[];
	backendBase?: string;
	/** The REPOS_FILE catalog: UI and backend repos with their layers and purposes. */
	repos?: readonly CatalogRepo[];
	/** RUN_DIR/context.md exists (the cross-repo context pack written before the spec). */
	context?: boolean;
	log: (line: string) => void;
}): Promise<{ prompt: string; skills: string[] }> {
	const { header, body } = await readAgentFile(options.here, options.role);
	const ticketMd = await readFile(join(options.run, "ticket.md"), "utf8").catch(() => "");
	const skills = await deliverSkills({
		agent: options.role,
		names: stepSkills(header, ticketMd),
		worktree: options.worktree,
		run: options.run,
		repoSkillDirs: options.repoSkillDirs,
		skillsPath: options.skillsPath,
		log: options.log,
	});
	const ste = steRoles().has(options.role) ? `\n${stePrompt()}\n\nThe factory checks every prose file you write against these rules. A write that breaks a hard rule is blocked, and the block names each fault. Text in code blocks (also Mermaid) is not checked.\n` : "";
	const backends = options.backends ?? [];
	const backendLine = backends.length === 0 ? "" : `
Backend repos: ${backends.map((b) => `${b.name}=${b.path} (base ${b.base ?? options.backendBase})`).join(" ")}. Each is a worktree on branch ${options.branch}, cut from its origin base. Read the UI and backend repos before deciding where the change belongs; do not assume a backend just because the ticket mentions a service. A reader only reads them. A writer changes a backend repo only when plan.md names it on a Repos: line, and commits there on the same branch. When one listed repo is a git submodule of another, change it in its own worktree, never inside the submodule. The factory pushes each changed repo and opens its PR.
`;
	const repos = options.repos ?? [];
	const repoLine = repos.length === 0 ? "" : `
Repositories in this factory: ${repoMap(repos)}. Search all of them with ff index search --all "<query>"; the spec names the repository or repositories the change belongs to.
`;
	const prompt = `${body.trim()}
${skills}${ste}${options.lessons ?? ""}${repoLine}${backendLine}
Isolation: you are one of several agents working on different tickets at the same time, each in its own git worktree. Work only in your cwd (this ticket's worktree on branch ${options.branch}) and RUN_DIR. Do not read or change other worktrees. Do not use git stash (one stash is shared by every worktree), and do not create, switch, move or delete branches or tags: a git hook refuses it. A server or container you start must use ports PORT_BASE to PORT_BASE+${options.portSpan - 1} (PORT_BASE=${options.portBase}, PORT is set to it) and the compose project in COMPOSE_PROJECT_NAME, and you must stop it before you finish.

Context: RUN_DIR=${options.run} TICKET=${options.cid} BASE=origin/${options.base} ROUND=${options.round} PR=${options.pr ?? "none yet"} VERIFY_CMD=${options.verifyCmd || "<none, use the repo documented checks>"}.${options.index ? ` Before walking files, search the code index: ff index search "<what you need>" answers with path:line hits (--k N for more, ff index map for the repo map).${repos.length > 0 ? ` For every UI and backend repo in the factory, use ff index search --all "<what you need>" (--repo <name> for one; ff index repos lists them; ff index map --repo <name> for a repo map).` : ""}` : ""}${options.context ? ` Read RUN_DIR/context.md first: it has the repository map and cross-repo leads (hybrid index and code-review-graph) for this ticket.` : ""}${(options.attachments ?? []).length > 0 ? ` Attachments: ${(options.attachments ?? []).map((a) => `RUN_DIR/${a.path} (${a.kind})`).join(", ")}: read them with the read tool; images are returned as images when the model accepts them.` : ""}${options.knowledge ? ` Knowledge base: search team documents with \`ff docs search "<what you need>"\` (it answers with source#heading citations). Cite the document source in spec.md and plan.md for every business rule that comes from a document.` : ""}${options.mcp ? ` External context from MCP servers is in RUN_DIR/context/ and listed in ticket.md: read those files and cite the source.` : ""}${options.context7 ? ` Live docs lookup: when you are unsure about a library, framework or platform API signature, call the docs_search tool before you rely on memory and cite the source URLs it returns. Query text leaves this machine; never put a secret in it.` : ""} Do your job now.`;
	return { prompt, skills: stepSkills(header, ticketMd) };
}

/** Roles that exist: an agent file in agents/ (deleting docs.md turns the docs writer off). */
export async function hasRole(here: string, role: string): Promise<boolean> {
	return readFile(join(here, "agents", `${role}.md`)).then(() => true, () => false);
}
