// Context7 live documentation lookup, on the factory host. Agents call the docs_search tool; the
// sandbox never sees CONTEXT7_API_KEY, and query text is redacted before it leaves the machine.
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { Config } from "./config.ts";
import { addEvent, StepDoc, type Ticket, TicketDoc } from "./docs.ts";
import { redact } from "./secrets.ts";

export const CONTEXT7_DEFAULT_URL = "https://context7.com/api/v3/search";

export type Context7Query = { query: string; library?: string; language?: string; version?: string };
export type Context7Result = { ok: boolean; text: string; source: string; error?: string; redacted: number };

/** One Context7 Search request (GET /api/v3/search?query=...&type=txt). Never throws: errors degrade to no docs. */
export async function searchContext7(
	query: Context7Query,
	options: { key?: string; url?: string; timeoutMs?: number } = {},
): Promise<Context7Result> {
	const clean = (value: string | undefined): { value: string | undefined; count: number } => {
		if (value === undefined || value.trim() === "") return { value: undefined, count: 0 };
		const out = redact(value);
		return { value: out.text, count: out.count };
	};
	const q = clean(query.query);
	const library = clean(query.library);
	const language = clean(query.language);
	const version = clean(query.version);
	const redacted = q.count + library.count + language.count + version.count;
	const base = options.url || CONTEXT7_DEFAULT_URL;
	let source = base;
	let url: URL;
	try {
		url = new URL(base);
		source = `${url.origin}${url.pathname}`;
		url.searchParams.set("query", q.value ?? "");
		url.searchParams.set("type", "txt");
		if (library.value !== undefined) url.searchParams.set("library", library.value);
		if (language.value !== undefined) url.searchParams.set("language", language.value);
		if (version.value !== undefined) url.searchParams.set("version", version.value);
	} catch (error) {
		return { ok: false, text: "", source, error: `bad CONTEXT7_URL: ${error instanceof Error ? error.message : String(error)}`, redacted };
	}
	if (q.value === undefined) return { ok: false, text: "", source, error: "empty query", redacted };
	const headers: Record<string, string> = { Accept: "text/plain, application/json", "User-Agent": "software-factory" };
	if (options.key) headers.Authorization = `Bearer ${options.key}`;
	try {
		const response = await fetch(url, { headers, signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) });
		const body = (await response.text()).slice(0, 12_000);
		if (!response.ok) {
			return { ok: false, text: "", source, error: `HTTP ${response.status}${body.trim() === "" ? "" : `: ${redact(body).text.slice(0, 200)}`}`, redacted };
		}
		return { ok: true, text: body.trim() === "" ? "(no documentation found)" : body, source, redacted };
	} catch (error) {
		return { ok: false, text: "", source, error: redact(error instanceof Error ? error.message : String(error)).text, redacted };
	}
}

const docsReply = (text: string) => ({ output: [{ type: "text" as const, text }] });

/**
 * The factory-side docs_search tool. It runs in the factory process (the API key stays on the host),
 * caps queries per ticket durably on the ticket, and logs the redacted query in the ticket events and
 * RUN_DIR/docs-queries.log. Errors never fail the step.
 */
export function createContext7Extension(config: Config, log: (line: string) => void) {
	const tool = defineTool({
		name: "docs_search",
		description:
			"Look up current official documentation for a library, framework or platform API (Context7). Use it before relying on uncertain API signatures and cite the source URLs it returns. The lookup runs on the factory host; query text leaves this machine and must never hold a secret.",
		parameters: Type.Object({
			query: Type.String({ description: "What to look up: API name, symbol or question" }),
			library: Type.Optional(Type.String({ description: "Library or framework name, e.g. react or next.js" })),
			language: Type.Optional(Type.String({ description: "Programming language hint" })),
			version: Type.Optional(Type.String({ description: "Library version hint" })),
		}),
		execute: async (args, api, context) => {
			if (!config.context7) return docsReply("Context7 docs lookup is off (CONTEXT7=0). Continue without it.");
			const step = await api.snapshot(StepDoc, api.conversationId, context);
			if (step === undefined || step.ticketId === "" || step.run === "") return docsReply("Context7 docs lookup is available only inside a ticket step.");
			const ticketId = step.ticketId;
			const ticket = (await api.snapshot(TicketDoc, ticketId, context)) as Ticket | undefined;
			if (ticket === undefined) return docsReply("Context7 docs lookup needs a ticket.");
			let used = 0;
			let allowed = false;
			await api.commit(async (tx) => {
				const t = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
				const count = t.docsQueries ?? 0;
				used = count;
				if (count >= config.context7MaxQueries) return;
				t.docsQueries = count + 1;
				used = count + 1;
				allowed = true;
			}, context);
			const clean = redact(args.query).text;
			const stamp = new Date().toISOString();
			if (!allowed) {
				await appendFile(join(step.run, "docs-queries.log"), `${stamp} limit query=${JSON.stringify(clean)}\n`);
				await api.commit(async (tx) => {
					const t = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
					addEvent(t, { kind: "docs", level: "warn", step: step.name, text: `docs_search limit reached (${config.context7MaxQueries} per ticket): ${clean.slice(0, 120)}` });
					t.updated = Date.now();
				}, context);
				log(`${step.ticketId} docs_search: limit reached (${used}/${config.context7MaxQueries})`);
				return docsReply(`Context7 query limit reached for this ticket (${config.context7MaxQueries}). Continue without live docs.`);
			}
			const started = Date.now();
			const result = await searchContext7(
				{ query: args.query, library: args.library, language: args.language, version: args.version },
				{ key: config.context7Key, url: config.context7Url },
			);
			const took = Date.now() - started;
			const hints = [
				args.library ? `library=${JSON.stringify(redact(args.library).text)}` : "",
				args.language ? `language=${JSON.stringify(redact(args.language).text)}` : "",
				args.version ? `version=${JSON.stringify(redact(args.version).text)}` : "",
			].filter(Boolean).join(" ");
			await appendFile(
				join(step.run, "docs-queries.log"),
				`${stamp} ${result.ok ? "ok" : "error"} query=${JSON.stringify(clean)}${hints === "" ? "" : ` ${hints}`}${result.ok ? "" : ` error=${JSON.stringify(result.error ?? "")}`} ${took}ms\n`,
			);
			log(`${step.ticketId} docs_search: ${result.ok ? "ok" : `error (${result.error})`} (${used}/${config.context7MaxQueries})`);
			await api.commit(async (tx) => {
				const t = (await tx.doc(TicketDoc, ticketId, ticketId)) as Ticket;
				addEvent(t, {
					kind: "docs",
					level: result.ok ? "info" : "warn",
					step: step.name,
					text: `docs_search ${result.ok ? `ok (${used}/${config.context7MaxQueries})` : `failed: ${result.error}`}: ${clean.slice(0, 120)}`,
				});
				t.updated = Date.now();
			}, context);
			if (!result.ok) return docsReply(`Context7 docs unavailable (${result.error}). Continue with the repo and your own knowledge.`);
			return docsReply(`${result.text}\n\nSource: ${result.source}`);
		},
	});
	return defineExtension({ name: "context7", tools: [tool] });
}

/** The doctor line: whether live docs lookup is on, without spending a query. */
export function context7Doctor(config: Pick<Config, "context7" | "context7Key" | "context7Url">): { ok: boolean; text: string } {
	if (!config.context7) return { ok: false, text: "Context7 docs lookup off (CONTEXT7=0; set CONTEXT7=1 for live docs)" };
	try {
		const url = new URL(config.context7Url);
		const endpoint = `${url.origin}${url.pathname}`;
		return {
			ok: true,
			text: `Context7 docs lookup enabled (${config.context7Key ? "CONTEXT7_API_KEY on the host" : "keyless, rate-limited by IP"}) at ${endpoint}; doctor does not query it`,
		};
	} catch {
		return { ok: false, text: `CONTEXT7_URL=${config.context7Url} is not a URL` };
	}
}
