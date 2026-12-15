// Sandbox egress policy: config parsing, allowlist matching, private IP/DNS-rebinding blocking,
// proxy env, the doctor line and the proxy server's refusals.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { after, describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { egressDoctor, egressEnv, egressProxyName, parseEgressConfig } from "../src/egress.ts";
import { allowTarget, DEFAULT_ALLOWED_DOMAINS, hostMatches, isBlockedIp, resolveAllowed, startProxy } from "../src/egress-proxy.ts";
import { here } from "./support.ts";

const baseEnv = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH, HOME: process.env.HOME, ...extra });

describe("egress policy", () => {
	it("parses the mode and list: a configured list selects allowlist, empty allowlist uses safe defaults", () => {
		assert.deepEqual(parseEgressConfig(baseEnv(), "docker"), { mode: "default", allowedDomains: [] });
		const listed = parseEgressConfig(baseEnv({ SANDBOX_ALLOWED_DOMAINS: " Registry.NPMJS.org, GitHub.com , " }), "docker");
		assert.deepEqual(listed, { mode: "allowlist", allowedDomains: ["registry.npmjs.org", "github.com"] });
		const defaults = parseEgressConfig(baseEnv({ SANDBOX_NETWORK: "allowlist" }), "docker");
		assert.equal(defaults.mode, "allowlist");
		assert.ok(defaults.allowedDomains.includes("registry.npmjs.org"));
		assert.ok(defaults.allowedDomains.includes("pypi.org"));
		assert.ok(defaults.allowedDomains.includes("repo.maven.apache.org"));
		assert.deepEqual(parseEgressConfig(baseEnv({ SANDBOX_NETWORK: "default", SANDBOX_ALLOWED_DOMAINS: "example.com" }), "docker"), { mode: "default", allowedDomains: [] });
		assert.equal(DEFAULT_ALLOWED_DOMAINS.length >= 8, true);
	});

	it("refuses invalid config, IP literals, loopback and allowlist mode with SANDBOX=none", () => {
		const bad = (env: Record<string, string>, sandbox: "docker" | "none" = "docker", message = /./) =>
			assert.throws(() => parseEgressConfig(baseEnv(env), sandbox), message);
		bad({ SANDBOX_NETWORK: "locked" }, "docker", /SANDBOX_NETWORK must be default or allowlist/);
		bad({ SANDBOX_ALLOWED_DOMAINS: "https://example.com" }, "docker", /not a domain name/);
		bad({ SANDBOX_ALLOWED_DOMAINS: "169.254.169.254" }, "docker", /IP address/);
		bad({ SANDBOX_ALLOWED_DOMAINS: "localhost" }, "docker", /loopback/);
		bad({ SANDBOX_ALLOWED_DOMAINS: "a..b" }, "docker", /not a domain name/);
		bad({ SANDBOX_NETWORK: "allowlist" }, "none", /SANDBOX=none cannot enforce SANDBOX_NETWORK=allowlist/);
		assert.throws(() => loadConfig(baseEnv({ SANDBOX: "none", SANDBOX_NETWORK: "allowlist" }), here), /SANDBOX=none cannot enforce/);
		assert.throws(() => loadConfig(baseEnv({ SANDBOX_NETWORK: "nope" }), here), /SANDBOX_NETWORK/);
	});

	it("blocks metadata, loopback, private and reserved IPs, and direct IP hosts", () => {
		for (const ip of ["169.254.169.254", "127.0.0.1", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fe80::1", "::ffff:169.254.169.254"]) {
			assert.equal(isBlockedIp(ip), true, ip);
		}
		for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"]) assert.equal(isBlockedIp(ip), false, ip);
		assert.equal(hostMatches("example.com", ["example.com"]), true);
		assert.equal(hostMatches("sub.example.com", ["example.com"]), true);
		assert.equal(hostMatches("a.sub.example.com", ["*.example.com"]), true);
		assert.equal(hostMatches("example.com", ["*.example.com"]), false);
		assert.equal(hostMatches("evil-example.com", ["example.com"]), false);
		assert.equal(hostMatches("example.org", ["example.com"]), false);
		assert.equal(hostMatches("169.254.169.254", ["169.254.169.254"]), false);
		assert.equal(hostMatches("8.8.8.8", ["8.8.8.8"]), false);
		assert.equal(hostMatches("localhost", ["localhost"]), false);
		assert.equal(allowTarget("example.com", 443, ["example.com"]).ok, true);
		assert.equal(allowTarget("example.com", 80, ["example.com"]).ok, true);
		assert.equal(allowTarget("example.com", 22, ["example.com"]).ok, false);
		assert.equal(allowTarget("169.254.169.254", 443, ["169.254.169.254"]).ok, false);
	});

	it("rejects a DNS answer inside a private range (DNS rebinding / metadata), and accepts a public answer", async () => {
		const allowed = ["example.com"];
		const publicAnswer = await resolveAllowed("example.com", 443, allowed, async () => [{ address: "93.184.216.34", family: 4 }] as never);
		assert.equal(publicAnswer.ok, true);
		const rebinding = await resolveAllowed("example.com", 443, allowed, async () => [{ address: "127.0.0.1", family: 4 }] as never);
		assert.equal(rebinding.ok, false);
		assert.match(rebinding.ok ? "" : rebinding.reason, /blocked address/);
		const metadata = await resolveAllowed("example.com", 443, allowed, async () => [{ address: "169.254.169.254", family: 4 }] as never);
		assert.equal(metadata.ok, false);
		const mixed = await resolveAllowed("example.com", 443, allowed, async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }] as never);
		assert.equal(mixed.ok, false, "one private answer is enough to reject");
	});

	it("builds the proxy env and the doctor lines", () => {
		const off = { mode: "default" as const, allowedDomains: [] };
		assert.deepEqual(egressEnv(off, "/data"), {});
		const on = { mode: "allowlist" as const, allowedDomains: ["example.com"] };
		const proxy = egressProxyName("/data");
		const env = egressEnv(on, "/data");
		assert.equal(env.HTTP_PROXY, `http://${proxy}:3128`);
		assert.equal(env.HTTPS_PROXY, `http://${proxy}:3128`);
		assert.equal(env.http_proxy, `http://${proxy}:3128`);
		assert.equal(env.https_proxy, `http://${proxy}:3128`);
		assert.match(env.NO_PROXY ?? "", /localhost/);
		assert.match(env.JAVA_TOOL_OPTIONS ?? "", new RegExp(`-Dhttps\\.proxyHost=${proxy}`));
		const doctorOff = egressDoctor({ sandboxImage: "img", dataDir: "/data", egress: off });
		assert.equal(doctorOff.ok, false);
		assert.match(doctorOff.text, /egress unrestricted/);
		const doctorOn = egressDoctor({ sandboxImage: "img", dataDir: "/data", egress: on });
		assert.equal(doctorOn.ok, true);
		assert.match(doctorOn.text, /egress allowlist via proxy factory-egress-/);
		assert.match(doctorOn.text, /1 domain\(s\): example\.com/);
	});
});

describe("egress proxy server", () => {
	let server: http.Server;
	let port = 0;
	const logs: string[] = [];
	it("starts on a test port with an allowlist", async () => {
		server = startProxy({ allowed: ["example.com"], port: 0, log: (line) => logs.push(line) });
		await new Promise<void>((resolve) => server.once("listening", () => resolve()));
		const address = server.address();
		port = typeof address === "object" && address !== null ? address.port : 0;
		assert.ok(port > 0);
	});
	after(() => new Promise<void>((resolve) => server.close(() => resolve())));

	const request = (path: string) => new Promise<number>((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, method: "GET", path }, (res) => {
			res.resume();
			res.on("end", () => resolve(res.statusCode ?? 0));
		});
		req.on("error", reject);
		req.end();
	});
	const connect = (target: string) => new Promise<number>((resolve, reject) => {
		const socket = net.connect(port, "127.0.0.1", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
		let data = "";
		socket.on("data", (chunk) => {
			data += chunk.toString();
			if (data.includes("\r\n\r\n")) {
				socket.destroy();
				resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1] ?? 0));
			}
		});
		socket.on("error", reject);
	});

	it("refuses hosts outside the allowlist, metadata, loopback, IP literals and other ports", async () => {
		assert.equal(await connect("example.org:443"), 403);
		assert.equal(await connect("169.254.169.254:443"), 403);
		assert.equal(await connect("localhost:443"), 403);
		assert.equal(await connect("93.184.216.34:443"), 403);
		assert.equal(await connect("example.com:22"), 403);
		assert.equal(await request("http://example.org/"), 403);
		assert.equal(await request("http://169.254.169.254/latest/meta-data/"), 403);
		assert.equal(await request("http://127.0.0.1:8080/"), 403);
		assert.ok(logs.some((l) => /BLOCK CONNECT example\.org:443/.test(l)), logs.join("\n"));
		assert.ok(logs.some((l) => /BLOCK CONNECT 169\.254\.169\.254:443/.test(l)));
	});
});
