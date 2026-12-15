// Sandbox egress policy: config parsing, the internal per-ticket Docker network and the shared
// allowlisting proxy container (egress-proxy.ts). In allowlist mode a ticket container is attached
// only to its own --internal network, so it has no route to the internet, the host LAN, other
// tickets or cloud metadata; its only way out is the proxy, which allows listed domains on ports
// 80 and 443. SANDBOX=none cannot enforce this, so allowlist mode refuses it.
import { createHash } from "node:crypto";
import { run } from "./git.ts";
import { DEFAULT_ALLOWED_DOMAINS } from "./egress-proxy.ts";

export type EgressMode = "default" | "allowlist";
export type EgressConfig = { readonly mode: EgressMode; readonly allowedDomains: readonly string[] };
export type EgressConfigSource = { readonly sandboxImage: string; readonly dataDir: string; readonly egress: EgressConfig };

/** Parse SANDBOX_NETWORK and SANDBOX_ALLOWED_DOMAINS; a configured list turns allowlist mode on. */
export function parseEgressConfig(env: NodeJS.ProcessEnv, sandbox: "docker" | "none"): EgressConfig {
	const rawMode = (env.SANDBOX_NETWORK ?? "").trim().toLowerCase();
	if (rawMode !== "" && rawMode !== "default" && rawMode !== "allowlist") {
		throw new Error(`SANDBOX_NETWORK must be default or allowlist, got ${rawMode}`);
	}
	const listed = (env.SANDBOX_ALLOWED_DOMAINS ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== "");
	for (const domain of listed) {
		if (/^\d+(?:\.\d+){3}$/.test(domain)) {
			throw new Error(`SANDBOX_ALLOWED_DOMAINS entry ${domain} is an IP address: list domain names only (private and metadata IPs are always blocked)`);
		}
		if (!/^(?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain) || domain.includes("..") || domain.endsWith(".")) {
			throw new Error(`SANDBOX_ALLOWED_DOMAINS entry ${domain} is not a domain name (no scheme, port or path)`);
		}
		if (domain === "localhost" || domain.endsWith(".localhost")) throw new Error(`SANDBOX_ALLOWED_DOMAINS cannot allow ${domain}: loopback is always blocked`);
	}
	const mode: EgressMode = rawMode === "allowlist" || (rawMode === "" && listed.length > 0) ? "allowlist" : "default";
	if (mode === "allowlist" && sandbox === "none") {
		throw new Error("SANDBOX=none cannot enforce SANDBOX_NETWORK=allowlist: use SANDBOX=docker, or SANDBOX_NETWORK=default to keep host networking unconfined");
	}
	return { mode, allowedDomains: mode === "allowlist" ? (listed.length > 0 ? listed : [...DEFAULT_ALLOWED_DOMAINS]) : [] };
}

export const egressProxyName = (dataDir: string) => `factory-egress-${createHash("sha1").update(dataDir).digest("hex").slice(0, 8)}`;
export const egressNetworkName = (cid: string) => `factory-${cid.toLowerCase().replace(/[^a-z0-9]/g, "-")}-egress`;

/** The proxy variables a sandbox shell gets (empty in default mode). */
export function egressEnv(egress: EgressConfig, dataDir: string): Record<string, string> {
	if (egress.mode !== "allowlist") return {};
	const proxy = egressProxyName(dataDir);
	const url = `http://${proxy}:3128`;
	const noProxy = "localhost,127.0.0.1,::1";
	return {
		HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url,
		NO_PROXY: noProxy, no_proxy: noProxy,
		JAVA_TOOL_OPTIONS: `-Dhttp.proxyHost=${proxy} -Dhttp.proxyPort=3128 -Dhttps.proxyHost=${proxy} -Dhttps.proxyPort=3128 -Dhttp.nonProxyHosts=localhost|127.0.0.1`,
		MAVEN_OPTS: `-Dhttp.proxyHost=${proxy} -Dhttp.proxyPort=3128 -Dhttps.proxyHost=${proxy} -Dhttps.proxyPort=3128 -Dhttp.nonProxyHosts=localhost|127.0.0.1`,
	};
}

const labelFor = (config: EgressConfigSource) =>
	createHash("sha1").update(`${config.sandboxImage}\n${config.egress.allowedDomains.join(",")}`).digest("hex").slice(0, 16);

/**
 * Make the ticket's internal network and the shared proxy container ready, and return what
 * ensureContainer and the step env need. Throws on any Docker failure (fail closed: the ticket never
 * runs with unrestricted network when allowlist mode is on).
 */
export async function prepareEgress(
	config: EgressConfigSource,
	cid: string,
	log: (line: string) => void = () => {},
): Promise<{ network: string; env: Record<string, string> } | null> {
	if (config.egress.mode !== "allowlist") return null;
	const network = egressNetworkName(cid);
	const proxy = egressProxyName(config.dataDir);
	const inspectNetwork = await run("docker", ["network", "inspect", "-f", "{{.Internal}}", network]);
	if (inspectNetwork.code === 0) {
		if (inspectNetwork.stdout.trim() !== "true") throw new Error(`egress network ${network} exists but is not internal: remove it (docker network rm ${network}) and run again`);
	} else {
		const made = await run("docker", ["network", "create", "--internal", "--label", "software-factory=1", network]);
		if (made.code !== 0) throw new Error(`cannot create egress network ${network} (fail closed): ${made.stderr.trim()}`);
	}
	const label = labelFor(config);
	const inspectProxy = await run("docker", ["inspect", "-f", '{{.State.Running}}|{{index .Config.Labels "software-factory.egress"}}', proxy]);
	const [running, found] = inspectProxy.stdout.trim().split("|");
	if (!(inspectProxy.code === 0 && running === "true" && found === label)) {
		if (inspectProxy.code === 0) await run("docker", ["rm", "-f", proxy]);
		const started = await run("docker", [
			"run", "-d", "--name", proxy,
			"--label", "software-factory=1", "--label", `software-factory.egress=${label}`,
			"-e", "EGRESS_PORT=3128", "-e", `EGRESS_ALLOWED=${config.egress.allowedDomains.join(",")}`,
			"--entrypoint", "node", config.sandboxImage, "/factory/durable/src/egress-proxy.ts",
		]);
		if (started.code !== 0) throw new Error(`cannot start egress proxy ${proxy} (fail closed): ${started.stderr.trim()}`);
		log(`egress proxy ${proxy} started (${config.egress.allowedDomains.length} allowed domain(s))`);
	}
	const connected = await run("docker", ["network", "connect", network, proxy]);
	if (connected.code !== 0 && !/already exists/i.test(connected.stderr)) {
		throw new Error(`cannot connect egress proxy to network ${network} (fail closed): ${connected.stderr.trim()}`);
	}
	return { network, env: egressEnv(config.egress, config.dataDir) };
}

/** Take the ticket's internal network away when its container goes (the shared proxy stays). */
export async function removeEgress(config: EgressConfigSource, cid: string): Promise<void> {
	if (config.egress.mode !== "allowlist") return;
	const network = egressNetworkName(cid);
	const proxy = egressProxyName(config.dataDir);
	await run("docker", ["network", "disconnect", "-f", network, proxy]);
	await run("docker", ["network", "rm", network]);
}

/** The doctor line: the egress mode, without starting or querying anything. */
export function egressDoctor(config: EgressConfigSource): { ok: boolean; text: string } {
	if (config.egress.mode !== "allowlist") {
		return { ok: false, text: "sandbox egress unrestricted (set SANDBOX_NETWORK=allowlist and SANDBOX_ALLOWED_DOMAINS to restrict; SANDBOX=none cannot enforce it)" };
	}
	const list = config.egress.allowedDomains;
	const shown = `${list.slice(0, 6).join(", ")}${list.length > 6 ? `, +${list.length - 6} more` : ""}`;
	return { ok: true, text: `sandbox egress allowlist via proxy ${egressProxyName(config.dataDir)} (${list.length} domain(s): ${shown}); internal network per ticket` };
}
