// Sub-agent task graph: the planner writes RUN_DIR/task-graph.json for complex tickets; the factory
// validates every AC is covered, write paths are disjoint, dependencies are acyclic and every task
// has a test or done check. The first version runs tasks sequentially in the same worktree with a
// fresh conversation per task and checks each task's owned files and done check.
const norm = (p: string) => p.trim().replace(/^\.\//, "").replace(/\/+$/, "");
const isDir = (p: string) => !/\.[A-Za-z0-9]+$/.test(norm(p));
const pathConflict = (aRaw: string, bRaw: string): boolean => {
	const a = norm(aRaw);
	const b = norm(bRaw);
	if (a === "" || b === "") return false;
	if (a === b) return true;
	const glob = (pattern: string, value: string) => {
		const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "\u0000").replace(/\*\*/g, "\u0001").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, "(?:.*/)?").replace(/\u0001/g, ".*")}$`);
		return re.test(value);
	};
	if (/[*?]/.test(a) && glob(a, b)) return true;
	if (/[*?]/.test(b) && glob(b, a)) return true;
	if (isDir(aRaw) && b.startsWith(`${a}/`)) return true;
	if (isDir(bRaw) && a.startsWith(`${b}/`)) return true;
	return false;
};

export type Subtask = {
	readonly id: string;
	readonly title: string;
	readonly acIds: readonly string[];
	readonly files: readonly string[];
	readonly repos?: readonly string[];
	readonly dependencies?: readonly string[];
	readonly testFiles?: readonly string[];
	readonly doneCheck?: string;
	readonly tier?: "low" | "medium" | "high";
	readonly skills?: readonly string[];
};
export type TaskGraph = { readonly tasks: readonly Subtask[] };
export const ownsPath = (files: readonly string[], file: string): boolean => files.some((owned) => pathConflict(owned, file));
export type ParsedGraph = { ok: true; graph: TaskGraph } | { ok: false; faults: string[] } | null;

export function parseTaskGraph(text: string, label = "task-graph.json"): ParsedGraph {
	if (text.trim() === "") return null;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { ok: false, faults: [`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`] };
	}
	const list = (raw as { tasks?: unknown } | null)?.tasks;
	if (!Array.isArray(list)) return { ok: false, faults: [`${label} must have a tasks array`] };
	const faults: string[] = [];
	const tasks: Subtask[] = [];
	for (const [i, item] of list.entries()) {
		const where = `tasks[${i}]`;
		if (typeof item !== "object" || item === null) {
			faults.push(`${where} must be an object`);
			continue;
		}
		const row = item as Record<string, unknown>;
		const id = typeof row.id === "string" ? row.id.trim() : "";
		if (!/^[a-z0-9][a-z0-9._-]{0,40}$/i.test(id)) faults.push(`${where}.id must be a short identifier`);
		const title = typeof row.title === "string" ? row.title.trim() : "";
		if (title === "") faults.push(`${where}.title is required`);
		const strings = (value: unknown, field: string, required = false): string[] => {
			if (value === undefined && !required) return [];
			if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || v.trim() === "")) {
				faults.push(`${where}.${field} must be an array of non-empty strings`);
				return [];
			}
			return value as string[];
		};
		const acIds = strings(row.acIds, "acIds", true);
		const files = strings(row.files, "files", true);
		const dependencies = strings(row.dependencies, "dependencies");
		const testFiles = strings(row.testFiles, "testFiles");
		const doneCheck = typeof row.doneCheck === "string" ? row.doneCheck.trim() : "";
		if (testFiles.length === 0 && doneCheck === "") faults.push(`${where} needs a testFiles entry or a doneCheck`);
		tasks.push({
			id, title, acIds, files,
			...(row.repos !== undefined ? { repos: strings(row.repos, "repos") } : {}),
			...(dependencies.length > 0 ? { dependencies } : {}),
			...(testFiles.length > 0 ? { testFiles } : {}),
			...(doneCheck !== "" ? { doneCheck } : {}),
			...(row.tier === "low" || row.tier === "medium" || row.tier === "high" ? { tier: row.tier } : {}),
			...(row.skills !== undefined ? { skills: strings(row.skills, "skills") } : {}),
		});
	}
	if (faults.length === 0) {
		const graph = { tasks };
		faults.push(...validateTaskGraph(graph));
	}
	return faults.length === 0 ? { ok: true, graph: { tasks } } : { ok: false, faults };
}

/** Semantic checks beyond field shapes. */
export function validateTaskGraph(graph: TaskGraph, acIds?: readonly string[]): string[] {
	const faults: string[] = [];
	const ids = new Set<string>();
	for (const task of graph.tasks) {
		if (ids.has(task.id)) faults.push(`task ${task.id} is listed twice`);
		ids.add(task.id);
	}
	for (const task of graph.tasks) {
		for (const dep of task.dependencies ?? []) if (!ids.has(dep)) faults.push(`task ${task.id} depends on unknown task ${dep}`);
	}
	// Dependencies must be acyclic (Kahn).
	const pending = new Map(graph.tasks.map((t) => [t.id, new Set(t.dependencies ?? [])]));
	const ready = [...pending.entries()].filter(([, deps]) => deps.size === 0).map(([id]) => id);
	const visited = new Set<string>();
	while (ready.length > 0) {
		const id = ready.pop()!;
		visited.add(id);
		for (const [other, deps] of pending) {
			if (!deps.delete(id)) continue;
			if (deps.size === 0 && !visited.has(other)) ready.push(other);
		}
	}
	if (visited.size !== graph.tasks.length) faults.push("task dependencies have a cycle");
	// No two tasks own the same write path.
	for (let i = 0; i < graph.tasks.length; i++) {
		for (let j = i + 1; j < graph.tasks.length; j++) {
			const a = graph.tasks[i]!;
			const b = graph.tasks[j]!;
			const shared = a.files.find((fa) => b.files.some((fb) => pathConflict(fa, fb)));
			if (shared !== undefined) faults.push(`tasks ${a.id} and ${b.id} both own ${shared}: write paths must be disjoint`);
		}
	}
	// Every acceptance criterion must map to at least one task.
	if (acIds !== undefined && acIds.length > 0) {
		const covered = new Set(graph.tasks.flatMap((t) => t.acIds.map((id) => id.toUpperCase())));
		for (const ac of acIds) if (!covered.has(ac.toUpperCase())) faults.push(`acceptance criterion ${ac} is not covered by any task`);
	}
	return faults;
}

/** Whether a ticket should decompose: SUBAGENTS=always, or auto for complex tickets with a graph. */
export function shouldDecompose(mode: "off" | "auto" | "always", graph: TaskGraph | null | undefined, complexity: number, consequence: number | null | undefined): boolean {
	if (mode === "off" || graph === undefined || graph === null || graph.tasks.length === 0) return false;
	if (mode === "always") return true;
	return graph.tasks.length > 1 && (complexity >= 3 || (consequence ?? 0) > 0.7);
}
