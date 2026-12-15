// The dashboard and the API the CLI uses, served by the process that owns the session (examples
// 19-json, 20-inbox, 21-late-join, 24-child-tasks): tickets, your sprint and production issues, a live
// stream of any agent step (a late client gets the current state first), steering, and the task graph.
//
// Safety: it listens on 127.0.0.1 by default. Requests must name an allowed Host (no DNS rebinding),
// and every POST carries the token this start wrote to state/dash.token (no cross-site requests: a
// page elsewhere cannot read it). Listening on another address requires DASH_PASSWORD (basic auth).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type AgentEvent, AssistantEntry, type ConversationId, watchEvents } from "@earendil-works/pi-durable";
import type { Ticket } from "./docs.ts";
import type { Factory } from "./host.ts";
import { budgetState } from "./budget.ts";
import { branchChanges, stepDiff } from "./diff.ts";
import { git } from "./git.ts";
import { addDocument, listDocuments, removeDocument, searchKnowledge, syncKnowledgeDir } from "./knowledge.ts";
import { mcpDoctor } from "./mcp.ts";
import { Metrics } from "./metrics.ts";
import { PHASES } from "./pipeline.ts";
import { score } from "./sentry.ts";
import { type Actor, atLeast, authenticate, loadUsers, LOCAL_ACTOR } from "./users.ts";
import { type ConnectionKind, removeAgent, saveAgent, saveSetup, setAgentEnabled, setupView, testConnection } from "./setup.ts";

const context = BACKGROUND_CONTEXT;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const MAX_BODY = 8 * 1024 * 1024;
/** How often the state stream looks for a change. */
const STREAM_MS = 400;

class HttpFail extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const same = (a: string, b: string) => {
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
};

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
	if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpFail(415, "send application/json");
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY) throw new HttpFail(413, "body too large");
		chunks.push(chunk as Buffer);
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text.trim() === "") return {};
	const parsed = JSON.parse(text) as unknown;
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpFail(400, "send a JSON object");
	return parsed as Record<string, unknown>;
}

const str = (value: unknown, name: string, max = 20_000): string => {
	if (typeof value !== "string" || value.trim() === "") throw new HttpFail(400, `${name} is required`);
	if (value.length > max) throw new HttpFail(400, `${name} is too long`);
	return value;
};
const id = (value: string) => {
	if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new HttpFail(400, "bad id");
	return value;
};

/** A run folder file for the dashboard: only known names, bounded. */
async function runFile(ticket: Ticket, name: string): Promise<string | null> {
	if (ticket.run === null || !/^[A-Za-z0-9._-]+$/.test(name)) return null;
	const text = await readFile(join(ticket.run, name), "utf8").catch(() => null);
	return text === null ? null : text.length > 200_000 ? `${text.slice(0, 200_000)}\n…(cut)` : text;
}

/** The compact live events the dashboard draws: text, tool calls and their output, steers. */
function compact(event: AgentEvent): Record<string, unknown> | null {
	switch (event.type) {
		case "snapshot": {
			type Shown = { kind: string; text?: string; name?: string; args?: string };
			const entries = event.entries.flatMap((entry): Shown[] => {
				if (AssistantEntry.is(entry)) {
					const message = entry.model?.[0] as { content?: { type: string; text?: string; name?: string; arguments?: unknown }[] } | undefined;
					return (message?.content ?? []).flatMap((part): Shown[] =>
						part.type === "text" && part.text ? [{ kind: "text", text: part.text }] : part.type === "toolCall" ? [{ kind: "tool", name: part.name, args: JSON.stringify(part.arguments ?? {}).slice(0, 500) }] : [],
					);
				}
				if (entry.kind === "pi.user") {
					const message = entry.model?.[0] as { content?: unknown } | undefined;
					const text = typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
					return [{ kind: "user", text: text.slice(0, 4000) }];
				}
				return [];
			});
			// A tool call the model is still writing: a late viewer of a live document starts from it.
			const partial = event.generation?.message as { content?: { type: string; name?: string; arguments?: unknown }[] } | undefined;
			const calls = (partial?.content ?? []).flatMap((part, index) => (part.type === "toolCall" ? [{ index, name: part.name, args: part.arguments ?? {} }] : []));
			return { type: "snapshot", entries, running: event.run !== undefined, calls };
		}
		case "message_update": {
			const text = event.changes.flatMap((c) => (c.type === "text_delta" ? [c.delta] : [])).join("");
			// Tool calls as the model writes them: the start (name, arguments so far) and each argument delta
			// by its path, so the dashboard can show a file the agent is writing as it is written.
			const calls = event.changes.flatMap((c): Record<string, unknown>[] => {
				if (c.type === "toolcall_start") {
					const block = c.block as { type?: string; name?: string; arguments?: unknown };
					return block.type === "toolCall" ? [{ type: "call_start", index: c.contentIndex, name: block.name, args: block.arguments ?? {} }] : [];
				}
				return c.type === "toolcall_delta" ? [{ type: "call_delta", index: c.contentIndex, path: c.path, delta: c.delta }] : [];
			});
			return text || calls.length > 0 ? { type: "delta", text, calls } : null;
		}
		case "message_end": {
			if (!AssistantEntry.is(event.entry)) return null;
			const message = event.entry.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
			const text = (message?.content ?? []).flatMap((p) => (p.type === "text" && p.text ? [p.text] : [])).join("");
			return { type: "text", text };
		}
		case "tool_execution_start":
			// Enough of the arguments for the dashboard's previews (an edit's old and new text, a write's start).
			return event.parentToolCallId ? null : { type: "tool", name: event.toolName, args: JSON.stringify(event.args).slice(0, 16_000) };
		case "tool_execution_update": {
			if (event.parentToolCallId || event.output === undefined) return null;
			const out = "set" in event.output ? event.output.set : (event.output.append ?? "");
			// replace: the tool's whole output window (a "set"), not more of it (an "append").
			return out ? { type: "output", text: out.slice(-4000), replace: "set" in event.output } : null;
		}
		case "tool_execution_end":
			return event.parentToolCallId ? null : { type: "tool_end", name: event.toolName };
		case "submission":
			return event.record.type === "input" && event.record.status === "placed" ? { type: "placed" } : null;
		case "run_end":
			return { type: "run_end" };
		case "auto_retry_start":
			return { type: "retry", attempt: event.attempt, error: event.errorMessage.slice(0, 500) };
		default:
			return null;
	}
}

export const _test = { compact };

export async function startServer(factory: Factory, options: { dashboardFile: string; tokenFile: string }): Promise<{ server: Server; url: string; token: string }> {
	const { dash } = factory.deps.config;
	const loopback = LOOPBACK.has(dash.host);
	if (!loopback && dash.password === "") throw new Error(`DASH_HOST=${dash.host} is not loopback: set DASH_PASSWORD too`);
	const token = randomBytes(24).toString("base64url");
	await writeFile(options.tokenFile, token, { mode: 0o600 });
	const allowed = new Set([...LOOPBACK, ...dash.allowedHosts.map((h) => h.toLowerCase())]);
	const page = await readFile(options.dashboardFile, "utf8");
	// The one script the page loads from here: the Mermaid bundle, read when first asked for.
	const mermaidFile = join(dirname(options.dashboardFile), "vendor", "mermaid.min.js");
	let mermaid: Buffer | null = null;

	const authorized = async (req: IncomingMessage): Promise<Actor> => {
		const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
		if (!allowed.has(host)) throw new HttpFail(421, "unknown Host");
		if (dash.password !== "") {
			const auth = req.headers.authorization ?? "";
			const given = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString("utf8").split(":").slice(1).join(":") : "";
			if (!same(given, dash.password)) throw new HttpFail(401, "password required");
		}
		const cfg = factory.deps.config;
		if (cfg.authMode === "users") {
			const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
			const rawToken = String(req.headers["x-user-token"] ?? "").trim() || bearer.trim();
			const actor = await authenticate(cfg.usersFile, rawToken);
			if (actor === null) throw new HttpFail(401, "user token required");
			return actor;
		}
		if (req.method === "POST" && !same(String(req.headers["x-factory-token"] ?? ""), token)) throw new HttpFail(403, "missing or wrong X-Factory-Token");
		return LOCAL_ACTOR;
	};
	const need = (actor: Actor, role: Actor["role"]) => {
		if (!atLeast(actor, role)) throw new HttpFail(403, `role ${actor.role} cannot do this (needs ${role})`);
	};

	const json = (res: ServerResponse, status: number, value: unknown) => {
		res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
		res.end(JSON.stringify(value));
	};

	const route = async (req: IncomingMessage, res: ServerResponse) => {
		const actor = await authorized(req);
		const url = new URL(req.url ?? "/", "http://dashboard");
		const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
		const method = req.method ?? "GET";
		if (method === "GET" && url.pathname === "/") {
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
				"X-Frame-Options": "DENY",
				"Referrer-Policy": "no-referrer",
			});
			res.end(page.replace("__FACTORY_TOKEN__", token));
			return;
		}
		if (method === "GET" && url.pathname === "/vendor/mermaid.min.js") {
			mermaid ??= await readFile(mermaidFile);
			res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "max-age=86400", "X-Content-Type-Options": "nosniff" });
			res.end(mermaid);
			return;
		}
		if (parts[0] !== "api") throw new HttpFail(404, "not found");
		const [, area, key, action] = parts;

		if (method === "GET" && area === "me") return json(res, 200, { actor, authMode: factory.deps.config.authMode });
		if (method === "GET" && area === "users") {
			need(actor, "admin");
			const doc = await loadUsers(factory.deps.config.usersFile);
			return json(res, 200, { users: doc.users.map((u) => ({ name: u.name, role: u.role, created: u.created })) });
		}
		if (method === "GET" && area === "digest") {
			const q = url.searchParams;
			const to = q.get("to") ?? new Date().toISOString().slice(0, 10);
			const from = q.get("from") ?? new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
			const audience = q.get("audience");
			return json(res, 200, await factory.runDigest({ from, to, audience: audience === "product" || audience === "sales" || audience === "support" || audience === "engineering" ? audience : "engineering", includeHighlights: q.get("highlights") === "1" }));
		}
		if (method === "GET" && area === "overview") return json(res, 200, await overview());
		if (method === "GET" && area === "board") return json(res, 200, await factory.board());
		if (method === "GET" && area === "lifecycle") return json(res, 200, await factory.lifecycleView());
		if (method === "POST" && area === "triggers" && key !== undefined && action === "run") {
			await body(req);
			return json(res, 200, await factory.runTrigger(id(key), "dashboard").catch((e: unknown) => { throw new HttpFail(400, e instanceof Error ? e.message : String(e)); }));
		}

		// Onboarding: the setup and its checks. Secrets leave as a mask only.
		if (area === "setup" && method === "GET") {
			need(actor, "admin");
			return json(res, 200, await setupView(factory.deps.config));
		}
		if (area === "setup" && key === "test" && method === "POST") {
			const input = await body(req);
			const kind = str(input.kind, "kind", 20) as ConnectionKind;
			if (!["clickup", "sentry", "github", "repo", "verify", "models"].includes(kind)) throw new HttpFail(400, "unknown check");
			return json(res, 200, await testConnection(factory.deps.config, kind));
		}
		if (area === "setup" && method === "POST") {
			need(actor, "admin");
			// A non-local dashboard already needs DASH_PASSWORD to start. Refuse secrets without it anyway.
			if (!loopback && dash.password === "") throw new HttpFail(409, "set DASH_PASSWORD before you save secrets on a non-local dashboard");
			const input = await body(req);
			const bad = (e: unknown) => {
				throw new HttpFail(400, e instanceof Error ? e.message : String(e));
			};
			const result = await saveSetup(factory.deps.config, {
				values: input.values !== null && typeof input.values === "object" ? (input.values as Record<string, unknown>) : undefined,
				clear: Array.isArray(input.clear) ? input.clear : [],
			}).catch(bad);
			return json(res, 200, { ...result, view: await setupView(factory.deps.config) });
		}
		if (area === "agents" && method === "POST") {
			need(actor, "admin");
			const input = await body(req);
			const role = str(input.role, "role", 40);
			const bad = (e: unknown) => {
				throw new HttpFail(400, e instanceof Error ? e.message : String(e));
			};
			if (input.remove === true) await removeAgent(factory.deps.config, role).catch(bad);
			else if (typeof input.enabled === "boolean") await setAgentEnabled(factory.deps.config, role, input.enabled).catch(bad);
			else await saveAgent(factory.deps.config, { role, prompt: input.prompt, skills: input.skills, cloneFrom: input.cloneFrom }).catch(bad);
			return json(res, 200, { agents: (await setupView(factory.deps.config)).agents });
		}
		if (method === "GET" && area === "decisions") {
			const numParam = (name: string) => {
				const raw = url.searchParams.get(name);
				if (raw === null || raw === "") return undefined;
				const n = Number(raw);
				return Number.isFinite(n) ? n : undefined;
			};
			const filter = {
				ticket: url.searchParams.get("ticket") ?? undefined,
				actor: url.searchParams.get("actor") ?? undefined,
				kind: url.searchParams.get("kind") ?? undefined,
				model: url.searchParams.get("model") ?? undefined,
				q: url.searchParams.get("q") ?? undefined,
				from: numParam("from"), to: numParam("to"), limit: numParam("limit"), offset: numParam("offset"),
			};
			if (url.searchParams.get("format") === "jsonl") {
				res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
				res.end(await factory.decisionsJsonl(filter));
				return;
			}
			return json(res, 200, await factory.decisions(filter));
		}
		if (method === "POST" && area === "retro") {
			await body(req);
			return json(res, 200, await factory.runRetro().catch((e: unknown) => { throw new HttpFail(400, e instanceof Error ? e.message : String(e)); }));
}
		if (method === "GET" && area === "claims") return json(res, 200, { claims: await factory.claims() });
		if (method === "POST" && area === "base" && key === "revalidate") {
			await body(req);
			return json(res, 200, await factory.revalidateBase());
}
		if (method === "GET" && area === "github" && key === "issues") {
			const { config } = factory.deps;
			const mine = url.searchParams.get("mine") !== "0";
			return json(res, 200, { configured: config.githubIssues.repo !== "", repo: config.githubIssues.repo, issues: await factory.githubIssues(mine).catch(() => []) });
		}
		if (method === "POST" && area === "prompt") {
			const input = await body(req);
			const text = str(input.text, "text", 20_000);
			const raw = Array.isArray(input.attachments) ? input.attachments : [];
			if (raw.length > 20) throw new HttpFail(400, "too many attachments (20 max)");
			const attachments = raw.map((entry) => {
				const row = entry as Record<string, unknown>;
				if (typeof row.name !== "string" || row.name.trim() === "") throw new HttpFail(400, "each attachment needs a name");
				if (typeof row.contentBase64 !== "string" && typeof row.content !== "string") throw new HttpFail(400, "each attachment needs content");
				return { name: row.name, mime: typeof row.mime === "string" ? row.mime : "", contentBase64: typeof row.contentBase64 === "string" ? row.contentBase64 : undefined, content: typeof row.content === "string" ? row.content : undefined };
			});
			return json(res, 200, await factory.startPrompt({ text, title: typeof input.title === "string" ? input.title : "", attachments, createClickUp: input.createClickUp === true, requester: typeof input.requester === "string" ? input.requester : "" }, { gate: input.gate !== false, autoApprove: input.autoApprove === true }).catch((e: unknown) => {
				throw new HttpFail(400, e instanceof Error ? e.message : String(e));
			}));
		}
		if (method === "GET" && area === "knowledge") {
			const { config } = factory.deps;
			const q = url.searchParams.get("q") ?? "";
			const k = Number(url.searchParams.get("k") ?? "5");
			return json(res, 200, {
				documents: await listDocuments(config.indexDir),
				knowledgeDir: config.knowledgeDir,
				mcp: mcpDoctor(config),
				...(q.trim() === "" ? {} : { search: await searchKnowledge(config.indexDir, q, { k: Number.isFinite(k) && k > 0 ? k : 5 }) }),
			});
		}
		if (method === "POST" && area === "knowledge") {
			const { config } = factory.deps;
			const input = await body(req);
			const action = typeof input.action === "string" ? input.action : "add";
			const bad = (e: unknown): never => {
				throw new HttpFail(400, e instanceof Error ? e.message : String(e));
			};
			if (action === "remove") {
				const docId = str(input.id, "id", 120);
				const removed = await removeDocument(config, docId).catch(bad);
				return json(res, 200, { removed, documents: await listDocuments(config.indexDir) });
			}
			if (action === "sync") {
				const dir = typeof input.dir === "string" && input.dir.trim() !== "" ? input.dir : config.knowledgeDir;
				const result = await syncKnowledgeDir(config, dir, (line) => factory.deps.log?.(line)).catch(bad);
				return json(res, 200, { ...result, documents: await listDocuments(config.indexDir) });
			}
			if (action === "add" || action === "update") {
				const content = str(input.content, "content", 500_000);
				const doc = await addDocument(config, {
					id: typeof input.id === "string" ? input.id : undefined,
					title: typeof input.title === "string" ? input.title : undefined,
					content,
					source: typeof input.source === "string" ? input.source : "dashboard",
					mustExist: action === "update",
				}, (line) => factory.deps.log?.(line)).catch(bad);
				return json(res, 200, { document: doc, documents: await listDocuments(config.indexDir) });
			}
			throw new HttpFail(400, "unknown knowledge action");



		}
		if (method === "GET" && area === "performance") return json(res, 200, await performance());
		if (method === "GET" && area === "scoreboard") return json(res, 200, await factory.scoreboard());
		if (method === "GET" && area === "stream") return state(res, url);
		if (method === "GET" && area === "sprint") {
			try {
				return json(res, 200, await factory.sprint(url.searchParams.get("refresh") === "1"));
			} catch (error) {
				return json(res, 200, { error: error instanceof Error ? error.message : String(error) });
			}
		}
		if (method === "GET" && area === "graph") return json(res, 200, await factory.graph());
		if (area === "lanes" && method === "GET") return json(res, 200, await factory.lanesView());
		if (area === "lanes" && method === "POST") {
			need(actor, "admin");
			const input = await body(req);
			const role = str(input.role, "role", 40);
			const model = typeof input.model === "string" ? input.model : null;
			const reset = typeof input.reset === "string" ? input.reset : undefined;
			if (model === null && reset === undefined) throw new HttpFail(400, "give model or reset");
			return json(res, 200, await factory.setLaneModel(role, model, reset).catch((e: unknown) => { throw new HttpFail(400, e instanceof Error ? e.message : String(e)); }));
		}
		if (area === "tickets" && key !== undefined) {
			const ticketId = id(key);
			if (method === "GET" && action === undefined) {
				const detail = await ticketDetail(ticketId);
				if (detail === null) throw new HttpFail(404, "unknown ticket");
				return json(res, 200, detail);
			}
			if (method === "GET" && action === "events") return stream(res, url, ticketId);
			if (method === "GET" && action === "models") return json(res, 200, await factory.ticketModels(ticketId));
			// What one agent step changed: GET /api/tickets/:id/steps/:step/diff
			if (method === "GET" && action === "steps" && parts[5] === "diff") {
				const ticket = await factory.ticket(ticketId);
				const step = ticket?.steps.find((s) => s.name === parts[4]);
				if (ticket === undefined || step === undefined) throw new HttpFail(404, "unknown ticket or step");
				if (ticket.worktree === null || !(await stat(ticket.worktree).then(() => true, () => false))) throw new HttpFail(409, "the ticket's worktree is gone (removed, or the PR was merged)");
				return json(res, 200, { step: step.name, role: step.role, model: step.model, status: step.status, ...(await stepDiff(ticket.worktree, step)) });
			}
			// What the branch changed against the base so far, for the Changes tab: GET /api/tickets/:id/changes
			if (method === "GET" && action === "changes") {
				const ticket = await factory.ticket(ticketId);
				if (ticket === undefined) throw new HttpFail(404, "unknown ticket");
				// The worktree is the ticket's own, never a path from the request.
				if (ticket.worktree === null || !(await stat(ticket.worktree).then(() => true, () => false))) throw new HttpFail(409, "the ticket's worktree is gone (removed, or the PR was merged)");
				const changes = await branchChanges(ticket.worktree, factory.deps.config.base).catch((e: unknown) => {
					throw new HttpFail(409, e instanceof Error ? e.message : String(e));
				});
				const pushed = ticket.branch !== null && (await git(ticket.worktree, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${ticket.branch}`)).code === 0;
				const repo = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec((await git(ticket.worktree, "remote", "get-url", "origin")).stdout.trim())?.[1];
				const web = pushed && repo ? `https://github.dev/${repo}/tree/${ticket.branch}` : null;
				return json(res, 200, { ...changes, worktree: ticket.worktree, branch: ticket.branch, pr: ticket.pr, pushed, web });
			}
			if (method === "POST") {
				const input = await body(req);
				if (action === "start") {
					need(actor, "requester");
					return json(res, 200, await factory.start(ticketId, { gate: input.gate !== false, build: input.build === true, fresh: input.fresh === true, autoApprove: input.autoApprove === true, pickModels: input.pickModels === true }));
				}
				if (action === "models") {
					const change = { role: typeof input.role === "string" ? input.role : undefined, model: typeof input.model === "string" ? input.model : null, confirm: input.confirm === true };
					return json(res, 200, await factory.setTicketModels(ticketId, change, actor.name).catch((e: unknown) => { throw new HttpFail(400, e instanceof Error ? e.message : String(e)); }));
				}
				if (action === "approve") {
					need(actor, "approver");
					return json(res, 200, await factory.approve(ticketId, typeof input.note === "string" ? input.note.slice(0, 20_000) : "", actor.name));
				}
				if (action === "stop") {
					need(actor, "operator");
					return json(res, 200, (await factory.stop(ticketId, actor.name), { ok: true }));
				}
				if (action === "answers" || action === "answer") {
					need(actor, "requester");
					const list = Array.isArray(input.answers) ? input.answers : [input];
					const parsed = list.map((x) => ({ id: str((x as { id?: unknown }).id, "id", 200), key: typeof (x as { key?: unknown }).key === "string" ? (x as { key: string }).key : undefined, text: typeof (x as { text?: unknown }).text === "string" ? (x as { text: string }).text : undefined }));
					return json(res, 200, await factory.answer(ticketId, parsed, actor.name).catch((e: unknown) => { throw new HttpFail(400, e instanceof Error ? e.message : String(e)); }));
				}
				if (action === "pair") {
					need(actor, "operator");
					const kind = typeof input.pairAction === "string" ? input.pairAction : "start";
					if (kind === "start") return json(res, 200, await factory.pairStart(ticketId, actor.name));
					if (kind === "show") return json(res, 200, await factory.pairWorkspace(ticketId).catch((e: unknown) => { throw new HttpFail(404, e instanceof Error ? e.message : String(e)); }));
					if (kind === "handback") return json(res, 200, await factory.pairHandback(ticketId, { note: typeof input.note === "string" ? input.note.slice(0, 4000) : "" }, actor.name));
					if (kind === "end") return json(res, 200, (await factory.pairEnd(ticketId, actor.name), { ok: true }));
					if (kind === "touch") return json(res, 200, (await factory.pairTouch(ticketId), { ok: true }));
					throw new HttpFail(400, "pairAction must be start, handback, end or touch");
				}
				if (action === "budget") {
					need(actor, "operator");
					const value = Number(input.usd);
					if (!Number.isFinite(value) || value < 0) throw new HttpFail(400, "usd must be a number >= 0");
					return json(res, 200, await factory.setBudget(ticketId, value).catch((e: unknown) => { throw new HttpFail(409, e instanceof Error ? e.message : String(e)); }));
				}
				if (action === "claims") {
					need(actor, "operator");
					const mode = str(input.mode, "mode", 10);
					if (mode !== "wait" && mode !== "warn") throw new HttpFail(400, "mode must be wait or warn");
					return json(res, 200, await factory.setClaimsMode(ticketId, mode).catch((e: unknown) => { throw new HttpFail(409, e instanceof Error ? e.message : String(e)); }));
				}
				if (action === "accept-triage") {
					need(actor, "approver");
					return json(res, 200, await factory.acceptTriage(ticketId, typeof input.by === "string" ? input.by : actor.name).catch((e: unknown) => { throw new HttpFail(409, e instanceof Error ? e.message : String(e)); }));
				}
				// Not running, not paused, or the budget is spent: the request conflicts with the ticket's state.
				const conflict = (error: unknown): never => {
					throw new HttpFail(409, error instanceof Error ? error.message : String(error));
				};
				if (action === "auto-approve") {
					need(actor, "approver");
					return json(res, 200, await factory.setAutoApprove(ticketId, input.on !== false, actor.name).catch(conflict));
				}
				if (action === "pause") {
					need(actor, "operator");
					return json(res, 200, await factory.pause(ticketId, "you", actor.name).catch(conflict));
				}
				if (action === "forget") return json(res, 200, await factory.forget(ticketId).catch(conflict));
				if (action === "revise") {
					const file = str(input.file, "file", 20);
					const comment = str(input.comment, "comment", 4000);
					return json(res, 200, await factory.revise(ticketId, { file, quote: typeof input.quote === "string" ? input.quote : "", comment }).catch(conflict));
				}
				if (action === "resume") {
					need(actor, "operator");
					return json(res, 200, await factory.resume(ticketId, `you (${actor.name})`, actor.name).catch(conflict));
				}
				if (action === "steer") {
					need(actor, "requester");
					return json(res, 200, await factory.steer(ticketId, str(input.text, "text"), actor.name));
				}
			}
		}
		if (area === "board" && method === "POST") {
			await body(req);
			need(actor, "requester");
			if (key === "sync" && action === undefined) return json(res, 200, await factory.syncBoardPrs());
			if (key === "prs" && parts[4] !== undefined && parts[5] === "review") {
				const item = await factory.reviewBoardPr(parts[4]).catch((e: unknown) => { throw new HttpFail(400, e instanceof Error ? e.message : String(e)); });
				return json(res, 200, item);
			}
		}
		if (area === "sentry" && method === "POST") {
			const input = await body(req);

			if (key === "sync" && action === undefined) return json(res, 200, await factory.syncSentry());
			if (key !== undefined && action === "incident") {
				const by = typeof input.by === "string" ? input.by : "you";
				if (input.action === "confirm") return json(res, 200, await factory.confirmIncident(id(key), by).catch((e: unknown) => { throw new HttpFail(400, e instanceof Error ? e.message : String(e)); }));
				if (input.action === "dismiss") return json(res, 200, await factory.dismissIncident(id(key), by).catch((e: unknown) => { throw new HttpFail(400, e instanceof Error ? e.message : String(e)); }));
				throw new HttpFail(400, "action must be confirm or dismiss");
			}
			if (key !== undefined && action === "fix") return json(res, 200, await factory.fixIssue(id(key)));
			if (key !== undefined && action === "dismiss") return json(res, 200, (await factory.triage(id(key), "dismissed"), { ok: true }));
			if (key !== undefined && action === "restore") return json(res, 200, (await factory.triage(id(key), "new"), { ok: true }));
		}
		if (area === "auto-merge" && method === "GET") return json(res, 200, factory.autoMergeStatus());
		if (area === "auto-merge" && method === "POST") {
			const input = await body(req);
			if (typeof input.enabled !== "boolean") throw new HttpFail(400, "enabled is required");
			return json(res, 200, factory.setAutoMerge(input.enabled));
		}
		if (area === "gc" && method === "POST") {
			need(actor, "admin");
			await body(req);
			return json(res, 200, { removed: await factory.gc() });
		}
		throw new HttpFail(404, "not found");
	};

	/** What the dashboard shows: every ticket, the Sentry inbox, the spend. */
	const overview = async () => {
		const tickets = await factory.tickets();
		const inbox = await factory.inbox();
		metrics.observe(tickets.reduce((n, t) => n + t.steps.filter((s) => s.status === "running").length, 0), tickets.filter((t) => t.state === "queued").length);
		const issues = Object.values(inbox.issues).map((i) => ({ ...i, score: score(i) })).sort((a, b) => b.score - a.score || b.lastSeen.localeCompare(a.lastSeen));
		const { config } = factory.deps;
		return {
			tickets,
			sentry: { configured: config.sentry.token !== "" && config.sentry.org !== "", environment: inbox.environment || config.sentry.environment, lastSync: inbox.lastSync, lastError: inbox.lastError, issues },
			sprintConfigured: config.clickup.sprintListId !== "" || config.clickup.sprintFolderId !== "",
			specGate: config.specGate,
			usage: factory.usage(),
			phases: config.lifecycle.phases.map((p) => ({ phase: p.key, label: p.label })),
		};
	};
	/** The Performance page: this process and the machine, the agents, and their model use. */
	const performance = async () => {
		const now = Date.now();
		const tickets = await factory.tickets();
		const queued = tickets.filter((t) => t.state === "queued").length;
		const entries = tickets.flatMap((ticket) => ticket.steps.map((step) => ({ ticket, step })));
		const live = entries.filter((x) => x.step.status === "running");
		const recent = entries.filter((x) => x.step.status !== "running").sort((a, b) => b.step.started - a.step.started).slice(0, 12);
		metrics.observe(live.length, queued);
		const steps = await Promise.all([...live, ...recent].map(async ({ ticket, step }) => {
			// A running step's usage is not committed until it ends: read its conversation now.
			const usage = step.usage ?? (step.status === "running" ? await factory.stepUsage(step.conversationId) : null);
			const session = step.sessionId === undefined ? null : metrics.session(step.sessionId);
			const ms = Math.max(0, (step.ended ?? now) - step.started - (step.pausedMs ?? 0));
			const tokens = usage?.tokens ?? 0;
			return {
				ticket: ticket.id, cid: ticket.cid, name: step.name, role: step.role, model: step.model, status: step.status,
				started: step.started, ms, tokens, cost: usage?.cost ?? 0, input: usage?.input ?? 0, output: usage?.output ?? 0,
				requests: session?.requests ?? 0, ttft: session?.ttft ?? null, tps: ms > 0 ? Math.round((tokens / ms) * 1000 * 10) / 10 : null,
			};
		}));
		const since = now - 86_400_000;
		const finished = entries.filter((x) => x.step.ended !== null && x.step.ended >= since);
		return {
			...metrics.snapshot(),
			usage: factory.usage(),
			agents: {
				running: live.length,
				queued,
				max: factory.deps.config.maxParallel,
				done24h: finished.filter((x) => x.step.status === "done").length,
				failed24h: finished.filter((x) => x.step.status === "failed").length,
			},
			steps,
		};
	};

	/** One ticket with its run folder files and its steps' usage so far, or null. */
	const ticketDetail = async (ticketId: string) => {
		const ticket = await factory.ticket(ticketId);
		if (ticket === undefined) return null;
		const incident = Object.values((await factory.inbox()).issues).find((i) => i.incident?.ticketId === ticket.id)?.incident ?? null;
		const files: Record<string, string | null> = {};
		const logs = ["route.log", "guard.log", "skills.log", "setup.log", "test-red.log", ...ticket.verify.map((v) => v.log), "pre-push.log"];
		for (const name of ["triage.md", "spec.md", "plan.md", "tests.md", "blocked.md", "verify-failed.md", "judge.txt", ...new Set([...ticket.reviews.map((r) => r.file), ...(ticket.steps ?? []).filter((s) => s.role === "review").map((s) => `review-${s.round}.md`)]), ...logs]) files[name] = await runFile(ticket, name);
		// A running step's usage so far (an ended step carries its own).
		const steps = await Promise.all((ticket.steps ?? []).map(async (s) => (s.usage == null ? { ...s, usage: await factory.stepUsage(s.conversationId) } : s)));
		return { ticket: { ...ticket, steps, events: ticket.events ?? [], paused: ticket.paused ?? null }, files, phases: factory.deps.config.lifecycle.phases.map((p) => ({ phase: p.key, label: p.label })), incident, claims: await factory.claims(), budget: budgetState(ticket, factory.deps.config.ticketBudgetUsd) };
	};
	/**
	 * The dashboard's state as server-sent events: the overview, and the ticket named by ?ticket=,
	 * each sent first and then again whenever it changes (checked every STREAM_MS here, where it is
	 * cheap, instead of the browser polling).
	 */
	const state = async (res: ServerResponse, url: URL) => {
		const wanted = url.searchParams.get("ticket");
		const ticketId = wanted === null || wanted === "" ? null : id(wanted);
		res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
		let last = { overview: "", ticket: "" };
		let busy = false;
		let open = true;
		const tick = async () => {
			if (busy || !open) return;
			busy = true;
			try {
				const o = JSON.stringify(await overview());
				if (o !== last.overview) res.write(`event: overview\ndata: ${o}\n\n`);
				last.overview = o;
				if (ticketId !== null) {
					const detail = await ticketDetail(ticketId);
					const t = JSON.stringify(detail ?? { error: "unknown ticket" });
					if (t !== last.ticket) res.write(`event: ticket\ndata: ${t}\n\n`);
					last.ticket = t;
				}
			} catch {
				// a closing session: the next tick or the reconnect tries again
			} finally {
				busy = false;
			}
		};
		await tick();
		const timer = setInterval(() => void tick(), STREAM_MS);
		const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
		res.on("close", () => {
			open = false;
			clearInterval(timer);
			clearInterval(ping);
			last = { overview: "", ticket: "" };
		});
	};

	/** Server-sent events of one step conversation: the current state first, then each change. */
	const stream = async (res: ServerResponse, url: URL, ticketId: string) => {
		const ticket = await factory.ticket(ticketId);
		const wanted = url.searchParams.get("conversation");
		const step = wanted === null ? ticket?.steps.findLast((s) => s.status === "running") ?? ticket?.steps.at(-1) : ticket?.steps.find((s) => String(s.conversationId) === wanted);
		if (step === undefined) throw new HttpFail(404, "no step to watch");
		const events = await watchEvents(factory.harness, step.conversationId as ConversationId, context);
		res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
		const send = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
		send({ type: "step", step: step.name, model: step.model, status: step.status });
		const first = compact(events.snapshot);
		if (first) send(first);
		events.start(async (batch) => {
			for (const event of batch) {
				const out = compact(event);
				if (out) send(out);
			}
		});
		const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
		res.on("close", () => {
			clearInterval(ping);
			void events.stop();
		});
	};

	const server = createServer((req, res) => {
		route(req, res).catch((error: unknown) => {
			const status = error instanceof HttpFail ? error.status : error instanceof SyntaxError ? 400 : 500;
			if (!res.headersSent) json(res, status, { error: error instanceof Error ? error.message : String(error) });
			else res.end();
		});
	});
	const metrics = new Metrics();
	const unwatch = factory.throttle.watch((use) => metrics.use(use));
	server.on("close", () => {
		metrics.stop();
		unwatch();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(dash.port, dash.host, () => resolve());
	});
	metrics.start();
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : dash.port;
	// Where clients on this machine reach it: listening on every address includes loopback.
	const host = dash.host === "0.0.0.0" || dash.host === "::" ? "127.0.0.1" : dash.host;
	return { server, url: `http://${host.includes(":") ? `[${host}]` : host}:${port}`, token };
}
