// MCP connectors: config validation, allowlist and read-only refusal, stdio and HTTP transports,
// redaction of secrets and sensitive JSON fields, fail-closed errors, and pipeline context prefetch.
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { TaskId } from "@earendil-works/pi-durable";
import { loadConfig } from "../src/config.ts";
import { agentShellEnv } from "../src/env.ts";
import { Factory } from "../src/host.ts";
import { callMcpTool, fetchMcpContext, loadMcpConfig, type McpConfig, type McpServer } from "../src/mcp.ts";
import { here, FakeGitHost, FakeTracker, fauxAgents, lanes, scratchRepo, testConfig } from "./support.ts";

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
	res.writeHead(status, { "Content-Type": "application/json", ...headers });
	res.end(JSON.stringify(body));
};

async function fakeHttpMcp() {
	const requests: { method: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> }[] = [];
	let failTool = false;
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += String(chunk);
		const body = raw.trim() === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
		requests.push({ method: req.method ?? "", headers: req.headers, body });
		const method = body.method;
		if (method === "initialize") return json(res, 200, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } } }, { "mcp-session-id": "sess-1" });
		if (method === "notifications/initialized") {
			res.writeHead(202);
			res.end();
			return;
		}
		if (method === "tools/call") {
			const params = body.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
			if (failTool) return json(res, 200, { jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ type: "text", text: "server error: boom" }] } });
			const payload = JSON.stringify({
				title: "Returns",
				answer: `tool ${params?.name ?? ""} saw ${String(params?.arguments?.query ?? "")}: refunds within 30 days.`,
				token: "leak-token-value-123",
				nested: { password: "pw-value", api_key: "key-value" },
				leak: "ghp_123456789012345678901234567890123456",
			});
			return json(res, 200, { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: payload }] } });
		}
		return json(res, 200, { jsonrpc: "2.0", id: body.id, result: {} });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : 0;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		requests,
		setFail: (value: boolean) => {
			failTool = value;
		},
		close: () => new Promise<void>((resolve) => {
			server.closeAllConnections();
			server.close(() => resolve());
		}),
	};
}

async function writeConfig(root: string, servers: unknown[]): Promise<string> {
	const file = join(root, "mcp.json");
	await writeFile(file, JSON.stringify({ servers }));
	return file;
}

const messageText = (message: Message) => (typeof message.content === "string" ? message.content : message.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""));

describe("mcp connectors", () => {
	it("parses MCP_SERVERS_FILE strictly: allowed tools, read-only default, auth env var name only", async () => {
		const w = await scratchRepo();
		try {
			const good = await writeConfig(w.root, [{ name: "kb", transport: "http", url: "http://127.0.0.1:1/mcp", tool: "search", allowedTools: ["search"], authEnv: "MY_TOKEN" }]);
			const config = loadConfig({ PATH: process.env.PATH, HOME: process.env.HOME, MCP: "1", MCP_SERVERS_FILE: good }, here);
			assert.equal(config.mcp.enabled, true);
			assert.equal(config.mcp.servers.length, 1);
			assert.equal(config.mcp.servers[0]!.readOnly, true);
			assert.equal(config.mcp.servers[0]!.argument, "query");
			assert.equal(config.mcp.servers[0]!.authEnv, "MY_TOKEN");
			assert.equal(loadMcpConfig({ MCP: "1", MCP_SERVERS_FILE: good }).enabled, true);
			const bad = async (servers: unknown[], pattern: RegExp) => {
				const file = await writeConfig(w.root, servers);
				assert.throws(() => loadMcpConfig({ MCP: "1", MCP_SERVERS_FILE: file }), pattern);
			};
			await bad([{ name: "kb", transport: "http", url: "http://x/mcp", tool: "search", allowedTools: ["read"] }], /must be in allowedTools/);
			await bad([{ name: "kb", transport: "http", url: "http://x/mcp", tool: "search", allowedTools: ["search"], authEnv: "Bearer abc" }], /authEnv must be an environment variable name/);
			await bad([{ name: "kb", transport: "http", url: "ftp://x", tool: "search", allowedTools: ["search"] }], /needs an http\(s\) url/);
			await bad([{ name: "kb", transport: "stdio", tool: "search", allowedTools: ["search"] }], /stdio server needs command/);
			await bad([{ name: "kb", transport: "http", url: "http://x", tool: "search", allowedTools: ["search"] }, { name: "kb", transport: "http", url: "http://x", tool: "search", allowedTools: ["search"] }], /duplicate MCP server name/);
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("allows only listed tools, refuses write-like tools on read-only servers, and redacts sensitive fields", async () => {
		const server = await fakeHttpMcp();
		try {
			process.env.MCP_TEST_TOKEN = "mcp-host-secret";
			const serverConfig: McpServer = {
				name: "kb", transport: "http", command: "", args: [], url: server.url, authEnv: "MCP_TEST_TOKEN",
				tool: "search", argument: "query", callArgs: {}, allowedTools: ["search"], readOnly: true, timeoutMs: 5_000,
			};
			const called = await callMcpTool(serverConfig, "search", { query: "returns" });
			assert.equal(called.ok, true, called.ok ? "" : called.error);
			const text = called.ok ? called.text : "";
			assert.match(text, /refunds within 30 days/);
			assert.ok(!text.includes("mcp-host-secret"));
			assert.ok(!text.includes("leak-token-value-123"));
			assert.ok(!text.includes("pw-value") && !text.includes("key-value"));
			assert.ok(!text.includes("ghp_123456789012345678901234567890123456"));
			assert.match(text, /\[redacted\]/);
			const toolCall = server.requests.find((r) => r.body.method === "tools/call");
			assert.equal(toolCall?.headers.authorization, "Bearer mcp-host-secret", "the host sends the token, never the agent");
			assert.equal(server.requests.length, 3, "initialize, initialized notification, tools/call");
			const before = server.requests.length;
			const blocked = await callMcpTool(serverConfig, "delete_page", { id: "1" });
			assert.equal(blocked.ok, false);
			assert.match(blocked.ok ? "" : blocked.error, /not in allowedTools/);
			assert.equal(server.requests.length, before, "a blocked tool never reaches the server");
			const writeLike: McpServer = { ...serverConfig, allowedTools: ["write_page"] };
			const refused = await callMcpTool(writeLike, "write_page", { text: "x" });
			assert.equal(refused.ok, false);
			assert.match(refused.ok ? "" : refused.error, /read-only/);
			assert.equal(server.requests.length, before);
			assert.ok(!("MCP_TEST_TOKEN" in agentShellEnv(process.env, { FACTORY_TICKET: "T-1" })), "agent shells never get the MCP token");
		} finally {
			delete process.env.MCP_TEST_TOKEN;
			await server.close();
		}
	});

	it("talks to a stdio MCP server and redacts its output", async () => {
		const w = await scratchRepo();
		try {
			const script = join(w.root, "fake-mcp.mjs");
			await writeFile(
				script,
				`import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === 1) console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } } }));
  if (m.id === 2) console.log(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: JSON.stringify({ answer: "stdio lookup ok", secret: "stdio-secret-value" }) }] } }));
});
`,
			);
			const serverConfig: McpServer = {
				name: "local", transport: "stdio", command: process.execPath, args: [script], url: "", authEnv: "",
				tool: "lookup", argument: "query", callArgs: {}, allowedTools: ["lookup"], readOnly: true, timeoutMs: 5_000,
			};
			const called = await callMcpTool(serverConfig, "lookup", { query: "anything" });
			assert.equal(called.ok, true, called.ok ? "" : called.error);
			const text = called.ok ? called.text : "";
			assert.match(text, /stdio lookup ok/);
			assert.ok(!text.includes("stdio-secret-value"));
			assert.match(text, /"secret": "\[redacted\]"/);
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("prefetches redacted MCP context into RUN_DIR/context, cites it in ticket.md and logs sources", async () => {
		const server = await fakeHttpMcp();
		const w = await scratchRepo();
		const secret = "mcp-host-secret-value";
		process.env.MCP_TEST_TOKEN = secret;
		let specPrompt = "";
		const ticketToken = "ghp_123456789012345678901234567890123456";
		const configFile = await writeConfig(w.root, [{ name: "kb", transport: "http", url: server.url, authEnv: "MCP_TEST_TOKEN", tool: "search", argument: "q", allowedTools: ["search"], readOnly: true }]);
		const config = testConfig(w.repo, w.data, { MCP: "1", MCP_SERVERS_FILE: configFile, VERIFY_CMD: "test -f README.md" });
		const { models } = fauxAgents({ onSpec: (messages) => { const first = messages.find((m) => m.role === "user"); if (first !== undefined) specPrompt = messageText(first); } });
		const factory = await Factory.open({ config, models, lanes, tracker: new FakeTracker(), gitHost: new FakeGitHost(), sentry: null, log: () => {}, gatePollMs: 50, admitPollMs: 50 });
		try {
			await factory.start("T-MCP", { gate: false });
			const taskId = (await factory.ticket("T-MCP"))!.taskId as TaskId;
			await factory.harness.waitForTask(taskId, BACKGROUND_CONTEXT);
			const t = (await factory.ticket("T-MCP"))!;
			assert.equal(t.state, "in_review", t.blocked ?? "");
			assert.match(specPrompt, /External context from MCP servers is in RUN_DIR\/context\//);
			const ticketMd = await readFile(join(t.run!, "ticket.md"), "utf8");
			assert.match(ticketMd, /## External context \(MCP\)/);
			assert.match(ticketMd, /kb\/search: RUN_DIR\/context\/kb\.md/);
			const context = await readFile(join(t.run!, "context", "kb.md"), "utf8");
			assert.match(context, /# MCP: kb \(search\)/);
			assert.match(context, /Source: mcp:\/\/kb\/search/);
			assert.match(context, /refunds within 30 days/);
			assert.ok(!context.includes(secret));
			assert.ok(!context.includes("leak-token-value-123"));
			assert.ok(!context.includes("pw-value") && !context.includes("key-value"));
			assert.ok(!context.includes(ticketToken));
			assert.match(context, /\[redacted\]/);
			assert.ok(t.events.some((e) => e.kind === "mcp" && /^MCP kb\/search: \d+ chars/.test(e.text)), t.events.map((e) => e.text).join("\n"));
			assert.match(await readFile(join(t.run!, "context", "mcp.log"), "utf8"), /kb search ok query=/);
			const call = server.requests.find((r) => r.body.method === "tools/call");
			assert.equal(call?.headers.authorization, `Bearer ${secret}`);
			assert.match(String((call?.body.params as { arguments?: { q?: string } } | undefined)?.arguments?.q ?? ""), /test ticket/);
			const configText = await readFile(configFile, "utf8");
			assert.ok(!configText.includes(secret), "the MCP config holds the env var name, not the token");
			for (const name of ["ticket.md", "context/kb.md", "context/mcp.log"]) {
				const text = await readFile(join(t.run!, name), "utf8");
				assert.ok(!text.includes(secret), `${name} must not contain the MCP token`);
				assert.ok(!text.includes(ticketToken), `${name} must not contain the raw query secret`);
			}
		} finally {
			delete process.env.MCP_TEST_TOKEN;
			await factory.close();
			await server.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("fails closed on unknown servers and server errors", async () => {
		const server = await fakeHttpMcp();
		server.setFail(true);
		const w = await scratchRepo();
		try {
			const configFile = await writeConfig(w.root, [{ name: "kb", transport: "http", url: server.url, tool: "search", allowedTools: ["search"], readOnly: true }]);
			const config: McpConfig = loadMcpConfig({ MCP: "1", MCP_SERVERS_FILE: configFile });
			const events: { level: string; text: string }[] = [];
			const run = join(w.root, "run");
			const { mkdir } = await import("node:fs/promises");
			await mkdir(run, { recursive: true });
			await writeFile(join(run, "ticket.md"), "# T\n\nMCP: ghost,kb\n\nreturns policy\n");
			const result = await fetchMcpContext({
				config: { mcp: config }, cid: "T-X", title: "Returns policy", ticketMd: await readFile(join(run, "ticket.md"), "utf8"), run,
				onEvent: (e) => { events.push({ level: e.level, text: e.text }); },
			});
			assert.deepEqual(result.used, []);
			assert.deepEqual(result.skipped.sort(), ["ghost", "kb"]);
			assert.ok(events.some((e) => e.level === "warn" && /ghost is not in the allowlist: skipped \(fail closed\)/.test(e.text)));
			assert.ok(events.some((e) => e.level === "warn" && /MCP kb\/search skipped \(fail closed\)/.test(e.text)));
			assert.equal(await readFile(join(run, "context", "kb.md"), "utf8").then(() => true, () => false), false, "a failed server leaves no context file");
			assert.equal(server.requests.filter((r) => r.body.method === "tools/call").length, 1, "only the allowlisted server was called");
			const log = await readFile(join(run, "context", "mcp.log"), "utf8");
			assert.match(log, /kb search error/);
		} finally {
			await server.close();
			await rm(w.root, { recursive: true, force: true });
		}
	});

	it("doctor lists configured servers and allowed tools without connecting", async () => {
		const w = await scratchRepo();
		try {
			const file = await writeConfig(w.root, [{ name: "kb", transport: "http", url: "http://127.0.0.1:9/mcp", tool: "search", allowedTools: ["search", "get_page"], authEnv: "MCP_TOKEN" }]);
			const config = loadMcpConfig({ MCP: "1", MCP_SERVERS_FILE: file });
			const { mcpDoctor } = await import("../src/mcp.ts");
			const lines = mcpDoctor({ mcp: config });
			assert.equal(lines.length, 1);
			assert.equal(lines[0]!.ok, true);
			assert.match(lines[0]!.text, /MCP kb: http http:\/\/127\.0\.0\.1:9\/mcp tool search \(search, get_page\), read-only, auth MCP_TOKEN/);
			const off = mcpDoctor({ mcp: loadMcpConfig({}) });
			assert.equal(off[0]!.ok, false);
			assert.match(off[0]!.text, /MCP connectors off/);
		} finally {
			await rm(w.root, { recursive: true, force: true });
		}
	});
});
