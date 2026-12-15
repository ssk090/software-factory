// People, roles and per-user session tokens. Local single-user mode keeps the existing dash token;
// AUTH_MODE=users requires a user token and checks the role on each action.
import { createHash, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";

export type Role = "viewer" | "requester" | "approver" | "operator" | "admin";
export type User = { name: string; role: Role; tokenHash: string; created: number };
export type UsersDoc = { users: User[] };
export type Actor = { name: string; role: Role };

export const ROLES: readonly Role[] = ["viewer", "requester", "approver", "operator", "admin"];
export const ROLE_RANK: Record<Role, number> = { viewer: 0, requester: 1, approver: 2, operator: 3, admin: 4 };
export const isRole = (value: string): value is Role => (ROLES as readonly string[]).includes(value);
export const atLeast = (actor: Pick<Actor, "role">, role: Role): boolean => ROLE_RANK[actor.role] >= ROLE_RANK[role];
export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");
export const LOCAL_ACTOR: Actor = { name: "local", role: "admin" };

export async function loadUsers(file: string): Promise<UsersDoc> {
	const text = await readFile(file, "utf8").catch(() => "");
	if (text.trim() === "") return { users: [] };
	const raw = JSON.parse(text) as Partial<UsersDoc>;
	return { users: Array.isArray(raw.users) ? raw.users.filter((u) => typeof u?.name === "string" && isRole(String(u.role)) && typeof u.tokenHash === "string") : [] };
}

export async function saveUsers(file: string, doc: UsersDoc): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const tmp = `${file}.tmp`;
	await writeFile(tmp, `${JSON.stringify(doc, null, "\t")}\n`, { mode: 0o600 });
	await rename(tmp, file);
}

/** Add a user and return the one-time token (only its hash is saved). */
export async function addUser(file: string, name: string, role: string): Promise<{ user: User; token: string }> {
	if (name.trim() === "" || !/^[A-Za-z0-9._@-]+$/.test(name)) throw new Error("user name must be letters, digits, . _ @ or -");
	if (!isRole(role)) throw new Error(`role must be one of ${ROLES.join(", ")}`);
	const doc = await loadUsers(file);
	if (doc.users.some((u) => u.name === name)) throw new Error(`user ${name} already exists`);
	const token = randomBytes(24).toString("base64url");
	const user: User = { name, role, tokenHash: hashToken(token), created: Date.now() };
	doc.users.push(user);
	await saveUsers(file, doc);
	return { user, token };
}

export async function removeUser(file: string, name: string): Promise<boolean> {
	const doc = await loadUsers(file);
	const before = doc.users.length;
	doc.users = doc.users.filter((u) => u.name !== name);
	if (doc.users.length === before) return false;
	await saveUsers(file, doc);
	return true;
}

/** Resolve a raw user token to an actor, or null. Constant-time compare over hashes. */
export async function authenticate(file: string, token: string): Promise<Actor | null> {
	if (token.trim() === "") return null;
	const hash = hashToken(token.trim());
	const doc = await loadUsers(file);
	const user = doc.users.find((u) => u.tokenHash.length === hash.length && timeSafeEqual(u.tokenHash, hash));
	return user === undefined ? null : { name: user.name, role: user.role };
}

function timeSafeEqual(a: string, b: string): boolean {
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0 && a.length === b.length;
}
