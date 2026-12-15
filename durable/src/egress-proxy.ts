// The allowlisting HTTP/HTTPS proxy container for ticket sandboxes (egress.ts starts it from
// SANDBOX_IMAGE). It forwards only allowlisted domains and only ports 80 and 443, resolves the
// hostname once and connects to that public address, and blocks metadata, LAN, loopback and other
// private targets. It logs one line per decision to stdout (docker logs <proxy>).
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { pathToFileURL } from "node:url";

export const DEFAULT_ALLOWED_DOMAINS: readonly string[] = [
	"registry.npmjs.org", "npmjs.org", "npmjs.com", "registry.yarnpkg.com", "yarnpkg.com",
	"pypi.org", "files.pythonhosted.org", "pythonhosted.org",
	"repo.maven.apache.org", "repo1.maven.org", "plugins.gradle.org", "services.gradle.org", "maven.google.com", "dl.google.com",
	"github.com", "api.github.com", "codeload.github.com", "raw.githubusercontent.com",
];

const METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "metadata", "instance-data"]);

export const normalizeHost = (host: string): string => host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

/** True for loopback, private, link-local, CGNAT, multicast and reserved addresses (including IPv4-mapped IPv6). */
export function isBlockedIp(ip: string): boolean {
	const value = normalizeHost(ip);
	if (value === "") return true;
	if (value.startsWith("::ffff:")) return isBlockedIp(value.slice(7));
	if (value.includes(":")) {
		if (value === "::" || value === "::1") return true;
		const first = value.split(":")[0] ?? "";
		if (/^f[cd]/.test(first) || /^fe[89ab]/.test(first)) return true;
		return false;
	}
	const parts = value.split(".").map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
	const [a, b] = parts as [number, number, number, number];
	return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Whether a hostname matches the allowlist: plain entries match the host and its subdomains, *.x only subdomains. */
export function hostMatches(host: string, allowed: readonly string[]): boolean {
	const h = normalizeHost(host);
	if (h === "" || METADATA_HOSTS.has(h) || h === "localhost" || h.endsWith(".localhost")) return false;
	// An IP literal must never bypass DNS-based checks; only allowlisted domain names reach here.
	if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) return false;
	return allowed.some((raw) => {
		const entry = normalizeHost(raw);
		if (entry.startsWith("*.")) return h.endsWith(`.${entry.slice(2)}`);
		const rule = normalizeHost(entry);
		return rule !== "" && (h === rule || h.endsWith(`.${rule}`));
	});
}

/** Whether a host and port are allowed before DNS resolution (ports 80 and 443 only). */
export function allowTarget(host: string, port: number, allowed: readonly string[]): { ok: boolean; reason?: string } {
	if (port !== 80 && port !== 443) return { ok: false, reason: `port ${port} is not allowed (only 80 and 443)` };
	if (METADATA_HOSTS.has(normalizeHost(host)) || normalizeHost(host) === "169.254.169.254") return { ok: false, reason: "metadata address is always blocked" };
	if (!hostMatches(host, allowed)) return { ok: false, reason: `${host} is not in the allowlist` };
	return { ok: true };
}

type Address = { address: string; family: number };
type Resolved = { ok: true; address: Address } | { ok: false; reason: string };

/** Resolve once, reject any private answer (DNS rebinding), and return the public address to connect to. */
export async function resolveAllowed(host: string, port: number, allowed: readonly string[], lookup = dns.lookup): Promise<Resolved> {
	const target = allowTarget(host, port, allowed);
	if (!target.ok) return { ok: false, reason: target.reason ?? "blocked" };
	let addresses: Address[];
	try {
		addresses = (await lookup(host, { all: true, verbatim: true })) as Address[];
	} catch (error) {
		return { ok: false, reason: `DNS lookup failed for ${host}: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (addresses.length === 0) return { ok: false, reason: `DNS lookup returned no address for ${host}` };
	const blocked = addresses.find((a) => isBlockedIp(a.address));
	if (blocked !== undefined) return { ok: false, reason: `${host} resolves to a blocked address (${blocked.address})` };
	return { ok: true, address: addresses[0]! };
}

const hostPort = (value: string, defaultPort: number): { host: string; port: number } | null => {
	const text = value.trim();
	if (text === "") return null;
	if (text.startsWith("[")) {
		const end = text.indexOf("]");
		if (end < 0) return null;
		const host = text.slice(1, end);
		const rest = text.slice(end + 1);
		const port = rest.startsWith(":") ? Number(rest.slice(1)) : defaultPort;
		return Number.isInteger(port) && port > 0 ? { host, port } : null;
	}
	const colon = text.lastIndexOf(":");
	if (colon > 0 && /^\d+$/.test(text.slice(colon + 1))) return { host: text.slice(0, colon), port: Number(text.slice(colon + 1)) };
	return { host: text, port: defaultPort };
};

export function startProxy(options: { allowed: readonly string[]; port?: number; log?: (line: string) => void }): http.Server {
	const allowed = options.allowed.length === 0 ? DEFAULT_ALLOWED_DOMAINS : options.allowed;
	const log = options.log ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
	const server = http.createServer((req, res) => {
		void (async () => {
			let url: URL;
			try {
				url = new URL(req.url ?? "");
			} catch {
				res.writeHead(400, { "Content-Type": "text/plain" });
				res.end("bad proxy request");
				return;
			}
			const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
			const resolved = await resolveAllowed(url.hostname, port, allowed);
			if (!resolved.ok) {
				log(`BLOCK ${req.method ?? "GET"} ${url.hostname}:${port} (${resolved.reason})`);
				res.writeHead(403, { "Content-Type": "text/plain" });
				res.end(`Blocked by factory egress allowlist: ${resolved.reason}\n`);
				return;
			}
			log(`ALLOW ${req.method ?? "GET"} ${url.hostname}:${port}`);
			const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: url.host };
			const upstream = http.request(
				{ host: resolved.address.address, port, method: req.method, path: `${url.pathname}${url.search}`, headers, setHost: false },
				(upstreamRes) => {
					res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
					upstreamRes.pipe(res);
				},
			);
			upstream.on("error", (error) => {
				log(`ERROR ${url.hostname}:${port} (${error.message})`);
				if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
				res.end(`Proxy error: ${error.message}\n`);
			});
			req.pipe(upstream);
		})().catch((error: unknown) => {
			log(`ERROR ${error instanceof Error ? error.message : String(error)}`);
			if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
			res.end("proxy error\n");
		});
	});

	server.on("connect", (req, clientSocket, head) => {
		void (async () => {
			const target = hostPort(req.url ?? "", 443);
			if (target === null) {
				clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
				return;
			}
			const resolved = await resolveAllowed(target.host, target.port, allowed);
			if (!resolved.ok) {
				log(`BLOCK CONNECT ${target.host}:${target.port} (${resolved.reason})`);
				clientSocket.end(`HTTP/1.1 403 Forbidden\r\nContent-Length: ${resolved.reason.length + 1}\r\nConnection: close\r\n\r\n${resolved.reason}\n`);
				return;
			}
			log(`ALLOW CONNECT ${target.host}:${target.port}`);
			const upstream = net.connect(target.port, resolved.address.address, () => {
				clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length > 0) upstream.write(head);
				upstream.pipe(clientSocket);
				clientSocket.pipe(upstream);
			});
			upstream.on("error", (error) => {
				log(`ERROR CONNECT ${target.host}:${target.port} (${error.message})`);
				clientSocket.destroy();
			});
			clientSocket.on("error", () => upstream.destroy());
		})().catch((error: unknown) => {
			log(`ERROR CONNECT (${error instanceof Error ? error.message : String(error)})`);
			clientSocket.destroy();
		});
	});
	server.listen(options.port ?? 3128, "0.0.0.0");
	return server;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const allowed = (process.env.EGRESS_ALLOWED ?? "").split(",").map((d) => d.trim()).filter(Boolean);
	startProxy({ allowed, port: Number(process.env.EGRESS_PORT || 3128) });
	console.log(`factory egress proxy listening on 3128 (${allowed.length === 0 ? DEFAULT_ALLOWED_DOMAINS.length : allowed.length} allowed domains)`);
}
