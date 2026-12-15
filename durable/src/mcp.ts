// Generic MCP connectors for external context. Servers are configured in config.env
// (MCP=1, MCP_SERVERS_FILE) with an allowlist of tools, a read-only flag and an auth env var name
// (never a token value). Before the spec writer runs, the factory calls each allowed read tool once
// with the ticket keywords, redacts sensitive fields and writes RUN_DIR/context/<server>.md. Tokens
// stay on the host; agents only read the redacted context files and the ticket events.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { keywords } from "./context.ts";
import { redact } from "./secrets.ts";

export type McpServer = {
	readonly name: string;
	readonly transport: "stdio" | "http";
	readonly command: string;
	readonly args: readonly string[];
	readonly url: string;
	/** Environment variable name that holds the token; the value stays on the host. */
	readonly authEnv: string;
	/** The read tool called to prefetch context for a ticket. */
	readonly tool: string;
	/** Argument name the query goes into (default query). */
	readonly argument: string;
	/** Fixed arguments merged with the query. */
	readonly callArgs: Record<string, unknown>;
	readonly allowedTools: readonly string[];
	readonly readOnly: boolean;
	readonly timeoutMs: number;
};
export type McpConfig = { readonly enabled: boolean; readonly servers: readonly McpServer[]; readonly file: string };

const WRITE_TOOL = /(?:^|_)(?:write|create|update|delete|remove|send|post|comment|reply|merge|close|set|add|upload|push|edit|patch|move|rename|archive|assign)(?:$|_)/i;

/** Load MCP=1 and the server allowlist from MCP_SERVERS_FILE. Invalid config is refused (fail closed). */
export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
	const enabled = /^(1|true)$/i.test((env.MCP ?? "").trim());
	const file = (env.MCP_SERVERS_FILE ?? "").trim();
	if (file === "") return { enabled, servers: [], file };
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		throw new Error(`MCP_SERVERS_FILE=${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
	}
	const raw = Array.isArray(parsed) ? parsed : (parsed as { servers?: unknown } | null)?.servers;
	if (!Array.isArray(raw)) throw new Error(`MCP_SERVERS_FILE=${file} must be a JSON array or { "servers": [...] }`);
	const servers: McpServer[] = [];
	const names = new Set<string>();
	for (const [index, entry] of raw.entries()) {
		const row = entry as Record<string, unknown>;
		const where = `${file} server ${index + 1}`;
		if (typeof row !== "object" || row === null) throw new Error(`${where} must be an object`);
		const name = typeof row.name === "string" ? row.name.trim() : "";
		if (!/^[a-z0-9][a-z0-9._-]{0,40}$/.test(name)) throw new Error(`${where}: name must be lowercase letters, digits, dot, dash or underscore`);
		if (names.has(name)) throw new Error(`${where}: duplicate MCP server name ${name}`);
		names.add(name);
		const transport = row.transport === "http" ? "http" : row.transport === "stdio" || row.transport === undefined ? "stdio" : null;
		if (transport === null) throw new Error(`${where} (${name}): transport must be stdio or http`);
		const command = typeof row.command === "string" ? row.command.trim() : "";
		const args = Array.isArray(row.args) ? row.args.filter((a): a is string => typeof a === "string") : [];
		const url = typeof row.url === "string" ? row.url.trim() : "";
		if (transport === "stdio" && command === "") throw new Error(`${where} (${name}): stdio server needs command`);
		if (transport === "http") {
			try {
				const u = new URL(url);
				if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("not http(s)");
			} catch {
				throw new Error(`${where} (${name}): http server needs an http(s) url`);
			}
		}
		const allowedTools = Array.isArray(row.allowedTools) ? row.allowedTools.filter((t): t is string => typeof t === "string" && t.trim() !== "") : [];
		if (allowedTools.length === 0) throw new Error(`${where} (${name}): allowedTools must list at least one tool`);
		const tool = typeof row.tool === "string" ? row.tool.trim() : "";
		if (!allowedTools.includes(tool)) throw new Error(`${where} (${name}): tool ${tool || "(missing)"} must be in allowedTools`);
		const authEnv = typeof row.authEnv === "string" ? row.authEnv.trim() : "";
		if (authEnv !== "" && !/^[A-Z_][A-Z0-9_]*$/.test(authEnv)) throw new Error(`${where} (${name}): authEnv must be an environment variable name, never a token`);
		const argument = typeof row.argument === "string" && row.argument.trim() !== "" ? row.argument.trim() : "query";
		const callArgs = typeof row.args === "object" && row.args !== null && !Array.isArray(row.args) ? (row.args as Record<string, unknown>) : {};
		const timeoutMs = typeof row.timeoutMs === "number" && row.timeoutMs >= 100 ? row.timeoutMs : 20_000;
		servers.push({ name, transport, command, args, url, authEnv, tool, argument, callArgs, allowedTools, readOnly: row.readOnly !== false, timeoutMs });
	}
	return { enabled, servers, file };
}

type Json = Record<string, unknown>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const SENSITIVE_KEY = /(?:^|_)(?:token|access_token|refresh_token|password|passwd|secret|client_secret|api_?key|private_?key|authorization|cookie|credential|credentials)s?$|token|password|secret|authorization|cookie|api_?key/i;

function sanitizeValue(value: unknown): unknown {
	if (typeof value === "string") return redact(value).text;
	if (Array.isArray(value)) return value.map(sanitizeValue);
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : sanitizeValue(item);
		return out;
	}
	return value;
}

/** Redact secrets and sensitive JSON fields before any MCP output reaches the model or a log. */
export function sanitizeMcpText(text: string): string {
	try {
		const parsed = JSON.parse(text) as unknown;
		return JSON.stringify(sanitizeValue(parsed), null, 2);
	} catch {
		return redact(text).text;
	}
}

const tokenFor = (server: McpServer, env: NodeJS.ProcessEnv = process.env): string => (server.authEnv === "" ? "" : (env[server.authEnv] ?? ""));

/** A stdio JSON-RPC exchange: initialize, notifications/initialized, one tools/call. */
async function stdioCall(server: McpServer, tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<{ text?: string; error?: string }> {
	let child: ChildProcessWithoutNullStreams;
	try {
		child = spawn(server.command, [...server.args], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } });
	} catch (error) {
		return { error: message(error) };
	}
	return await new Promise((resolve) => {
		let done = false;
		let buffer = "";
		let stderr = "";
		const finish = (result: { text?: string; error?: string }) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				child.kill("SIGKILL");
			} catch {
				// gone
			}
			resolve(result);
		};
		const timer = setTimeout(() => finish({ error: `MCP server ${server.name} timed out after ${timeoutMs} ms` }), timeoutMs);
		const send = (payload: Json) => {
			if (done) return;
			try {
				child.stdin.write(`${JSON.stringify(payload)}\n`);
			} catch {
				// close or error event reports it
			}
		};
		child.on("error", (error) => finish({ error: message(error) }));
		child.stdin.on("error", () => undefined);
		child.stderr.on("data", (chunk: Buffer | string) => {
			stderr = `${stderr}${String(chunk)}`.slice(-600);
		});
		child.stdout.on("data", (chunk: Buffer | string) => {
			buffer += String(chunk);
			let at: number;
			while ((at = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, at).trim();
				buffer = buffer.slice(at + 1);
				if (line === "") continue;
				let msg: Json;
				try {
					msg = JSON.parse(line) as Json;
				} catch {
					continue;
				}
				if (msg.error !== undefined && msg.id !== undefined) {
					finish({ error: `MCP ${server.name}: ${JSON.stringify(msg.error).slice(0, 400)}` });
					return;
				}
				if (msg.id === 1) {
					send({ jsonrpc: "2.0", method: "notifications/initialized" });
					send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } });
					continue;
				}
				if (msg.id !== 2) continue;
				const result = msg.result as Json | undefined;
				const content = Array.isArray(result?.content) ? (result.content as Json[]) : [];
				const text = content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => String(c.text)).join("\n");
				if (result?.isError === true) finish({ error: `MCP ${server.name} ${tool}: ${(text || "tool error").slice(0, 400)}` });
				else finish({ text });
				return;
			}
		});
		child.on("close", (code) => {
			if (!done) finish({ error: `MCP server ${server.name} exited (${code ?? "killed"})${stderr.trim() === "" ? "" : `: ${stderr.trim().slice(-200)}`}` });
		});
		send({
			jsonrpc: "2.0", id: 1, method: "initialize",
			params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "software-factory", version: "1" } },
		});
	});
}

async function httpRpc(url: string, payload: Json, headers: Record<string, string>, timeoutMs: number): Promise<{ msg?: Json; headers: Headers; error?: string }> {
	let response: Response;
	try {
		response = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
	} catch (error) {
		return { headers: new Headers(), error: message(error) };
	}
	const raw = await response.text().catch(() => "");
	if (!response.ok) return { headers: response.headers, error: `HTTP ${response.status}: ${raw.slice(0, 300)}` };
	let msg: Json | undefined;
	try {
		msg = JSON.parse(raw) as Json;
	} catch {
		// Streamable HTTP may answer with SSE data lines: take the last JSON-RPC object.
		for (const line of raw.split("\n")) {
			if (!line.startsWith("data:")) continue;
			try {
				msg = JSON.parse(line.slice(5).trim()) as Json;
			} catch {
				// keep looking
			}
		}
	}
	if (msg === undefined) return { headers: response.headers, error: "MCP HTTP response was not JSON-RPC JSON" };
	if (msg.error !== undefined) return { headers: response.headers, error: JSON.stringify(msg.error).slice(0, 400) };
	return { msg, headers: response.headers };
}

async function httpCall(server: McpServer, tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<{ text?: string; error?: string }> {
	const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "software-factory" };
	const token = tokenFor(server);
	if (token !== "") headers.authorization = `Bearer ${token}`;
	const init = await httpRpc(
		server.url,
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "software-factory", version: "1" } } },
		headers,
		timeoutMs,
	);
	if (init.error !== undefined || init.msg === undefined) return { error: `MCP ${server.name}: ${init.error ?? "no initialize response"}` };
	const session = init.headers.get("mcp-session-id");
	if (session) headers["mcp-session-id"] = session;
	await httpRpc(server.url, { jsonrpc: "2.0", method: "notifications/initialized" }, headers, timeoutMs).catch(() => undefined);
	const called = await httpRpc(server.url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } }, headers, timeoutMs);
	if (called.error !== undefined || called.msg === undefined) return { error: `MCP ${server.name} ${tool}: ${called.error ?? "no response"}` };
	const result = called.msg.result as Json | undefined;
	const content = Array.isArray(result?.content) ? (result.content as Json[]) : [];
	const text = content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => String(c.text)).join("\n");
	if (result?.isError === true) return { error: `MCP ${server.name} ${tool}: ${(text || "tool error").slice(0, 400)}` };
	return { text };
}

export type McpCallResult = { ok: true; text: string } | { ok: false; error: string };

/** Call one tool on a configured server, enforcing the allowlist, the read-only flag and redaction. */
export async function callMcpTool(server: McpServer, tool: string, args: Record<string, unknown>, options: { timeoutMs?: number } = {}): Promise<McpCallResult> {
	if (!server.allowedTools.includes(tool)) return { ok: false, error: `MCP ${server.name}: tool ${tool} is not in allowedTools` };
	if (server.readOnly && WRITE_TOOL.test(tool)) return { ok: false, error: `MCP ${server.name}: tool ${tool} looks like a write and the server is read-only` };
	const timeoutMs = options.timeoutMs ?? server.timeoutMs;
	const result = server.transport === "http" ? await httpCall(server, tool, args, timeoutMs) : await stdioCall(server, tool, args, timeoutMs);
	if (result.error !== undefined) return { ok: false, error: result.error };
	return { ok: true, text: sanitizeMcpText(result.text ?? "") };
}

export type McpContextEvent = { level: "info" | "warn"; kind: "mcp"; text: string };
export type McpContextResult = { used: { server: string; tool: string; file: string; chars: number }[]; skipped: string[] };

/** Fetch ticket context from the configured MCP servers into RUN_DIR/context/ and ticket.md. */
export async function fetchMcpContext(options: {
	config: Pick<Config, "mcp">;
	cid: string;
	title: string;
	ticketMd: string;
	run: string;
	onEvent?: (event: McpContextEvent) => Promise<void> | void;
	log?: (line: string) => void;
}): Promise<McpContextResult> {
	const { config, run } = options;
	const result: McpContextResult = { used: [], skipped: [] };
	if (!config.mcp.enabled || config.mcp.servers.length === 0) return result;
	const optIn = /^MCP:\s*(.+)$/im.exec(options.ticketMd)?.[1]?.trim() ?? "";
	if (/^(?:none|off)$/i.test(optIn)) {
		result.skipped.push("ticket MCP: none");
		return result;
	}
	const wanted = optIn === "" ? null : optIn.split(",").map((s) => s.trim()).filter(Boolean);
	const selected: McpServer[] = [];
	for (const name of wanted ?? []) {
		const server = config.mcp.servers.find((s) => s.name === name);
		if (server === undefined) {
			result.skipped.push(name);
			await options.onEvent?.({ level: "warn", kind: "mcp", text: `MCP server ${name} is not in the allowlist: skipped (fail closed)` });
		} else selected.push(server);
	}
	if (wanted === null) selected.push(...config.mcp.servers);
	if (selected.length === 0) return result;
	const words = keywords(`${options.title}\n${options.ticketMd}`).slice(0, 5);
	const query = words.join(" ") || options.title.trim() || options.cid;
	const dir = join(run, "context");
	await mkdir(dir, { recursive: true });
	const stamp = new Date().toISOString();
	const logLines: string[] = [];
	const read = await readFile(join(run, "ticket.md"), "utf8").catch(() => options.ticketMd);
	for (const server of selected) {
		const args = { ...server.callArgs, [server.argument]: query };
		const called = await callMcpTool(server, server.tool, args);
		if (!called.ok) {
			await rm(join(dir, `${server.name}.md`), { force: true });
			result.skipped.push(server.name);
			logLines.push(`${stamp} ${server.name} ${server.tool} error ${redact(called.error).text.slice(0, 200)}`);
			await options.onEvent?.({ level: "warn", kind: "mcp", text: `MCP ${server.name}/${server.tool} skipped (fail closed): ${redact(called.error).text.slice(0, 300)}` });
			options.log?.(`${options.cid} MCP ${server.name} failed: ${redact(called.error).text}`);
			continue;
		}
		const file = `${server.name}.md`;
		const body = `# MCP: ${server.name} (${server.tool})\n\nQuery: ${query}\nSource: mcp://${server.name}/${server.tool}\n\n${called.text}\n`;
		await writeFile(join(dir, file), body);
		const chars = called.text.length;
		result.used.push({ server: server.name, tool: server.tool, file: `context/${file}`, chars });
		logLines.push(`${stamp} ${server.name} ${server.tool} ok query=${JSON.stringify(query)} chars=${chars}`);
		await options.onEvent?.({ level: "info", kind: "mcp", text: `MCP ${server.name}/${server.tool}: ${chars} chars from ${query.slice(0, 120)} (context/${file})` });
		options.log?.(`${options.cid} MCP ${server.name}/${server.tool}: ${chars} chars`);
	}
	await writeFile(join(dir, "mcp.log"), `${logLines.join("\n")}${logLines.length === 0 ? "" : "\n"}`);
	if (result.used.length > 0 && !read.includes("## External context (MCP)")) {
		const lines = ["", "## External context (MCP)", "", "Fetched by the factory before the spec writer runs. Redacted; cite the source in spec.md and plan.md.", ""];
		for (const item of result.used) lines.push(`- ${item.server}/${item.tool}: RUN_DIR/context/${item.server}.md (query: ${query})`);
		lines.push("");
		await writeFile(join(run, "ticket.md"), `${read.trimEnd()}\n${lines.join("\n")}`);
	}
	return result;
}

/** Doctor lines: each configured MCP server and its allowlist, without connecting (no side effects). */
export function mcpDoctor(config: Pick<Config, "mcp">): { ok: boolean; text: string }[] {
	if (!config.mcp.enabled) return [{ ok: false, text: "MCP connectors off (MCP=0; set MCP=1 and MCP_SERVERS_FILE for external context)" }];
	if (config.mcp.servers.length === 0) return [{ ok: false, text: `MCP=1 but no servers configured (MCP_SERVERS_FILE=${config.mcp.file || "empty"})` }];
	return config.mcp.servers.map((server) => ({
		ok: true,
		text: `MCP ${server.name}: ${server.transport} ${server.transport === "http" ? server.url : server.command} tool ${server.tool} (${server.allowedTools.join(", ")}), ${server.readOnly ? "read-only" : "writes allowed"}, auth ${server.authEnv || "none"}`,
	}));
}
