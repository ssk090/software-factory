// A tiny MCP stdio client for code-review-graph: one `serve` process per context gather, initialize,
// one cross_repo_search_tool call, then close. It speaks newline-delimited JSON-RPC like the MCP
// server in ~/.pi/agent/mcp.json; no dependency and no long-lived daemon. When the binary, the
// registry or a graph is missing the call returns an error and the ticket carries on with the
// hybrid index alone.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type GraphHit = { repo: string; name: string; kind: string; path: string; line: number };
export type GraphSearchResult = { hits: GraphHit[]; summary: string | null; error: string | null };

type Json = Record<string, unknown>;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Strip the host checkout prefix from a graph file path, so context.md stays repo-relative. */
function relativePath(file: string, repoPath: string): string {
	if (repoPath !== "" && file.startsWith(`${repoPath}/`)) return file.slice(repoPath.length + 1);
	return file;
}

export async function graphCrossRepoSearch(options: {
	command: string;
	query: string;
	repos?: readonly string[];
	timeoutMs?: number;
	limit?: number;
	maxResults?: number;
}): Promise<GraphSearchResult> {
	const query = options.query.trim();
	if (query === "") return { hits: [], summary: null, error: "empty query" };
	const command = options.command.trim() || "code-review-graph";
	const timeoutMs = options.timeoutMs ?? 20_000;
	let child: ChildProcessWithoutNullStreams;
	try {
		child = spawn(command, ["serve"], { stdio: ["pipe", "pipe", "pipe"] });
	} catch (error) {
		return { hits: [], summary: null, error: message(error) };
	}
	return await new Promise<GraphSearchResult>((resolve) => {
		let done = false;
		let buffer = "";
		let stderr = "";
		const finish = (result: GraphSearchResult) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
			resolve(result);
		};
		const timer = setTimeout(() => finish({ hits: [], summary: null, error: `code-review-graph timed out after ${timeoutMs} ms` }), timeoutMs);
		const send = (payload: Json) => {
			if (done) return;
			try {
				child.stdin.write(`${JSON.stringify(payload)}\n`);
			} catch {
				// the close or error event reports it
			}
		};
		child.on("error", (error) => finish({ hits: [], summary: null, error: message(error) }));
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
					finish({ hits: [], summary: null, error: JSON.stringify(msg.error).slice(0, 400) });
					return;
				}
				if (msg.id === 1) {
					send({ jsonrpc: "2.0", method: "notifications/initialized" });
					send({
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: {
							name: "cross_repo_search_tool",
							arguments: {
								query,
								...(options.repos !== undefined && options.repos.length > 0 ? { repos: [...options.repos] } : {}),
								limit: options.limit ?? 3,
								max_results: options.maxResults ?? 30,
							},
						},
					});
					continue;
				}
				if (msg.id !== 2) continue;
				const result = msg.result as Json | undefined;
				if (result?.isError === true) {
					const content = Array.isArray(result.content) ? (result.content as Json[]) : [];
					const text = content.find((c) => c.type === "text" && typeof c.text === "string")?.text as string | undefined;
					finish({ hits: [], summary: null, error: `code-review-graph: ${(text ?? "tool error").slice(0, 400)}` });
					return;
				}
				const content = Array.isArray(result?.content) ? (result.content as Json[]) : [];
				const text = content.find((c) => c.type === "text" && typeof c.text === "string")?.text as string | undefined;
				if (text === undefined) {
					finish({ hits: [], summary: null, error: "code-review-graph returned no text" });
					return;
				}
				let data: Json;
				try {
					data = JSON.parse(text) as Json;
				} catch {
					finish({ hits: [], summary: null, error: "code-review-graph returned invalid JSON" });
					return;
				}
				if (data.status !== undefined && data.status !== "ok") {
					finish({ hits: [], summary: typeof data.summary === "string" ? data.summary : null, error: String(data.error ?? data.message ?? data.status).slice(0, 400) });
					return;
				}
				const raw = Array.isArray(data.results) ? (data.results as Json[]) : [];
				const hits: GraphHit[] = raw
					.filter((r) => typeof r.name === "string")
					.map((r) => ({
						repo: typeof r.repo === "string" ? r.repo : "",
						name: String(r.name),
						kind: typeof r.kind === "string" ? r.kind : "",
						path: relativePath(typeof r.file_path === "string" ? r.file_path : "", typeof r.repo_path === "string" ? r.repo_path : ""),
						line: Number.isFinite(Number(r.line_start)) ? Number(r.line_start) : 0,
					}));
				finish({ hits, summary: typeof data.summary === "string" ? data.summary : null, error: null });
				return;
			}
		});
		child.on("close", (code) => {
			if (!done) finish({ hits: [], summary: null, error: `code-review-graph exited (${code ?? "killed"})${stderr.trim() === "" ? "" : `: ${stderr.trim().slice(-240)}`}` });
		});
		send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "software-factory", version: "1" } },
		});
	});
}
