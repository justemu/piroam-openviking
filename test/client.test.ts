// The OpenViking HTTP client against a local mock server: request shapes, headers and error handling.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, it } from "node:test";
import { OpenVikingClient, OpenVikingError } from "../ov-client.ts";

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: unknown };

let server: Server;
let url: string;
let seen: Seen[];
let sessions = new Set<string>();

beforeEach(async () => {
	seen = [];
	sessions = new Set();
	server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
		});
		req.on("end", () => {
			const body = raw === "" ? undefined : JSON.parse(raw);
			seen.push({ method: req.method ?? "GET", url: req.url ?? "", headers: req.headers, body });
			const send = (status: number, payload: unknown) => {
				res.writeHead(status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(payload));
			};
			const path = req.url ?? "";
			if (req.method === "GET" && path.startsWith("/api/v1/sessions/")) {
				const id = decodeURIComponent(path.split("?")[0]!.split("/").pop()!);
				if (sessions.has(id)) send(200, { status: "ok", result: { session_id: id } });
				else send(404, { status: "error", error: { code: "NOT_FOUND", message: "no session" } });
				return;
			}
			if (req.method === "POST" && path === "/api/v1/sessions") {
				const id = (body as { session_id: string }).session_id;
				if (sessions.has(id)) send(409, { status: "error", error: { code: "ALREADY_EXISTS", message: "exists" } });
				else {
					sessions.add(id);
					send(200, { status: "ok", result: { session_id: id } });
				}
				return;
			}
			if (req.method === "POST" && path.endsWith("/messages/batch")) {
				send(200, { status: "ok", result: { added: 1 } });
				return;
			}
			if (req.method === "POST" && path.endsWith("/commit")) {
				send(200, { status: "ok", result: { status: "accepted", archived: true } });
				return;
			}
			if (req.method === "DELETE" && path.startsWith("/api/v1/sessions/")) {
				send(200, { status: "ok", result: {} });
				return;
			}
			if (req.method === "POST" && path === "/api/v1/search/find") {
				send(200, {
					status: "ok",
					result: {
						memories: [
							{
								uri: "viking://user/pi/peers/piroam-t-1/memories/preferences/a.md",
								abstract: "Prefers short answers.",
								overview: null,
								score: 0.9,
							},
						],
					},
				});
				return;
			}
			if (req.method === "GET" && path.startsWith("/api/v1/content/read")) {
				if (decodeURIComponent(path).includes("bad")) {
					send(404, { status: "error", error: { code: "NOT_FOUND", message: "no such memory" } });
				} else send(200, { status: "ok", result: "# Memory\nShort answers." });
				return;
			}
			if (req.method === "DELETE" && path.startsWith("/api/v1/fs")) {
				send(200, { status: "ok", result: {} });
				return;
			}
			send(500, { status: "error", error: { code: "UNEXPECTED", message: `unhandled ${req.method} ${path}` } });
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("creates a session with peer memory policy and batches tagged messages", async () => {
	const client = new OpenVikingClient({ url, apiKey: "k-test" });
	await client.ensureSession({
		sessionId: "piroam-abc",
		memoryTypes: ["preferences"],
		commitMessages: 10,
		commitTokens: 50000,
	});
	const create = seen.find((entry) => entry.method === "POST" && entry.url === "/api/v1/sessions");
	assert.ok(create);
	assert.equal(create.headers["x-api-key"], "k-test");
	assert.deepEqual(create.body, {
		session_id: "piroam-abc",
		memory_policy: { self: { enabled: false }, peer: { enabled: true }, memory_types: ["preferences"] },
		auto_commit_policy: {
			pending_token_threshold: 50000,
			message_count_threshold: 10,
			idle_timeout_seconds: 0,
			keep_recent_count: 0,
			min_commit_interval_seconds: 0,
		},
	});
	await client.batchAddMessages("piroam-abc", [
		{ role: "user", content: "[person Ann] hi", peer_id: "piroam-s-1", source_message_ids: ["7"] },
	]);
	const batch = seen.find((entry) => entry.method === "POST" && entry.url.endsWith("/messages/batch"));
	assert.ok(batch);
	assert.deepEqual(batch.body, {
		messages: [{ role: "user", content: "[person Ann] hi", peer_id: "piroam-s-1", source_message_ids: ["7"] }],
	});
	assert.deepEqual(await client.commitSession("piroam-abc"), { committed: true });
});

it("searches one peer with the actor header and explicit target, reads and deletes", async () => {
	const client = new OpenVikingClient({ url, apiKey: "k-test" });
	const hits = await client.findInPeer({ peerId: "piroam-t-1", query: "answers", limit: 3 });
	assert.equal(hits.length, 1);
	const find = seen.find((entry) => entry.url === "/api/v1/search/find");
	assert.ok(find);
	assert.equal(find.headers["x-openviking-actor-peer"], "piroam-t-1");
	assert.deepEqual(find.body, {
		query: "answers",
		target_uri: ["viking://~/peers/piroam-t-1/memories"],
		context_type: ["memory"],
		limit: 3,
	});
	assert.equal(
		await client.readContent("viking://user/pi/peers/piroam-t-1/memories/preferences/a.md"),
		"# Memory\nShort answers.",
	);
	await client.deleteUri("viking://~/peers/piroam-t-1");
	const del = seen.find((entry) => entry.method === "DELETE" && entry.url.startsWith("/api/v1/fs"));
	assert.ok(del);
});

it("ignores an already existing session and reports HTTP errors", async () => {
	const client = new OpenVikingClient({ url, apiKey: "k-test" });
	sessions.add("piroam-dup");
	await client.ensureSession({ sessionId: "piroam-dup", memoryTypes: [], commitMessages: 10, commitTokens: 50000 });
	const create = seen.find((entry) => entry.method === "POST" && entry.url === "/api/v1/sessions");
	assert.equal(create, undefined);
	await assert.rejects(
		() => new OpenVikingClient({ url, apiKey: "k-test" }).readContent("viking://user/a/bad.md"),
		(error: unknown) => error instanceof OpenVikingError,
	);
});
