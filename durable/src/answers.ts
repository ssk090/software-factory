// Structured questions and answers in the run folder (RUN_DIR/questions.json, RUN_DIR/answers.json).
// A question has 2 to 4 concrete options; open text stays allowed as "other". Answers are locked once
// given, validated against the question schema, and recorded on the ticket.
export type AnswerOption = { key: string; label: string; detail?: string };
export type Question = { id: string; question: string; why?: string; options: AnswerOption[]; allowOther?: boolean; defaultKey?: string };
export type Answer = { id: string; key?: string; text?: string; by: string; at: number };

export type ParseQuestions = { ok: true; questions: Question[] } | { ok: false; faults: string[] };

export function parseQuestions(text: string, label = "questions.json"): ParseQuestions {
	if (text.trim() === "") return { ok: true, questions: [] };
	let raw: unknown;
	try { raw = JSON.parse(text); } catch (e) { return { ok: false, faults: [`${label} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`] }; }
	if (!Array.isArray(raw)) return { ok: false, faults: [`${label} must be a JSON array`] };
	const faults: string[] = [];
	const questions: Question[] = [];
	const ids = new Set<string>();
	raw.forEach((entry, index) => {
		const where = `${label}[${index}]`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) { faults.push(`${where} must be an object`); return; }
		const q = entry as Record<string, unknown>;
		if (typeof q.id !== "string" || q.id.trim() === "") faults.push(`${where}.id must be a non-empty string`);
		else if (ids.has(q.id.trim())) faults.push(`${where}.id "${q.id}" is duplicated`);
		else ids.add(q.id.trim());
		if (typeof q.question !== "string" || q.question.trim() === "") faults.push(`${where}.question must be a non-empty string`);
		if (q.why !== undefined && typeof q.why !== "string") faults.push(`${where}.why must be a string`);
		if (q.allowOther !== undefined && typeof q.allowOther !== "boolean") faults.push(`${where}.allowOther must be a boolean`);
		const options: AnswerOption[] = [];
		if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) faults.push(`${where}.options must hold 2 to 4 options`);
		else {
			const keys = new Set<string>();
			q.options.forEach((o, oi) => {
				const ow = `${where}.options[${oi}]`;
				if (typeof o !== "object" || o === null || Array.isArray(o)) { faults.push(`${ow} must be an object`); return; }
				const opt = o as Record<string, unknown>;
				if (typeof opt.key !== "string" || opt.key.trim() === "") faults.push(`${ow}.key must be a non-empty string`);
				else if (keys.has(opt.key)) faults.push(`${ow}.key "${opt.key}" is duplicated`);
				else keys.add(opt.key);
				if (typeof opt.label !== "string" || opt.label.trim() === "") faults.push(`${ow}.label must be a non-empty string`);
				if (opt.detail !== undefined && typeof opt.detail !== "string") faults.push(`${ow}.detail must be a string`);
				options.push({ key: String(opt.key ?? "").trim(), label: String(opt.label ?? "").trim(), ...(typeof opt.detail === "string" ? { detail: opt.detail } : {}) });
			});
		}
		if (q.defaultKey !== undefined) {
			if (typeof q.defaultKey !== "string" || !options.some((o) => o.key === q.defaultKey)) faults.push(`${where}.defaultKey must match an option key`);
		}
		if (typeof q.id === "string" && typeof q.question === "string") {
			questions.push({
				id: q.id.trim(), question: q.question.trim(), ...(typeof q.why === "string" ? { why: q.why } : {}), options,
				allowOther: q.allowOther === true, ...(typeof q.defaultKey === "string" ? { defaultKey: q.defaultKey } : {}),
			});
		}
	});
	return faults.length > 0 ? { ok: false, faults } : { ok: true, questions };
}

export type AnswerInput = { id: string; key?: string; text?: string };
export type ValidateAnswerResult = { ok: true; answers: Answer[] } | { ok: false; faults: string[] };

/** Validate one or more answers against the questions, refusing unknown ids, bad keys and duplicates. */
export function validateAnswers(questions: readonly Question[], input: readonly AnswerInput[], existing: readonly Answer[], by: string, now = Date.now()): ValidateAnswerResult {
	const faults: string[] = [];
	const answered = new Set(existing.map((a) => a.id));
	const out: Answer[] = [];
	if (input.length === 0) faults.push("no answers given");
	for (const item of input) {
		const q = questions.find((x) => x.id === item.id);
		if (q === undefined) { faults.push(`unknown question id: ${item.id}`); continue; }
		if (answered.has(item.id)) { faults.push(`question ${item.id} is already answered`); continue; }
		const key = typeof item.key === "string" && item.key.trim() !== "" ? item.key.trim() : undefined;
		const text = typeof item.text === "string" && item.text.trim() !== "" ? item.text.trim() : undefined;
		if (key === undefined && text === undefined) { faults.push(`question ${item.id}: choose a key or enter text`); continue; }
		if (key !== undefined && !q.options.some((o) => o.key === key)) { faults.push(`question ${item.id}: unknown option key ${key}`); continue; }
		if (key === undefined && q.allowOther !== true) { faults.push(`question ${item.id}: free text is not allowed for this question`); continue; }
		answered.add(item.id);
		out.push({ id: item.id, ...(key !== undefined ? { key } : {}), ...(text !== undefined ? { text } : {}), by, at: now });
	}
	return faults.length > 0 ? { ok: false, faults } : { ok: true, answers: out };
}

/** The answers as readable Markdown for the agents' next prompt and RUN_DIR/answers.md. */
export function answersMarkdown(questions: readonly Question[], answers: readonly Answer[]): string {
	const lines = ["# Answers from the requester", ""];
	for (const a of answers) {
		const q = questions.find((x) => x.id === a.id);
		const option = q?.options.find((o) => o.key === a.key);
		lines.push(`- ${a.id}: ${q?.question ?? "(unknown question)"}`);
		if (option) lines.push(`  Chosen: ${option.key} (${option.label})${a.text ? `, note: ${a.text}` : ""}`);
		else lines.push(`  Answer: ${a.text ?? a.key ?? ""}`);
		lines.push(`  By: ${a.by}`);
	}
	lines.push("");
	return lines.join("\n");
}

export function answersSection(answers: readonly Answer[], questions: readonly Question[]): string {
	if (answers.length === 0) return "";
	return `\n${answersMarkdown(questions, answers)}`;
}
