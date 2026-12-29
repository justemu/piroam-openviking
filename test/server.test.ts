// Server-side tests: connection URL editing and roles, memory switches/values, scope ticks, and peer/URI helpers.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { ConnectionKind, MemoryKind, ScopeKind } from "../contract.ts";
import { openVikingPlugin } from "../plugin.ts";
import serverFacet, { ovSessionId, peerOfMemoryUri, scopePeer, sessionPeer } from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

function start<K extends typeof ConnectionKind | typeof MemoryKind | typeof ScopeKind>(Kind: K) {
	return kindServer({ name: openVikingPlugin.name, root: ROOT, server: serverFacet }, Kind, context);
}

describe("peer and URI helpers", () => {
	it("derives safe prefixed ids and parses peer memory URIs", () => {
		const s = sessionPeer("0199-abc" as never);
		assert.match(s, /^piroam-s-[0-9a-f]{24}$/);
		const t = scopePeer("0199-def" as never);
		assert.match(t, /^piroam-t-[0-9a-f]{24}$/);
		assert.notEqual(s, t);
		assert.match(ovSessionId("0199-abc" as never, "main"), /^piroam-[0-9a-f]{32}$/);
		assert.equal(ovSessionId("0199-abc" as never, "main"), ovSessionId("0199-abc" as never, "main"));
		assert.equal(peerOfMemoryUri(`viking://user/alice/peers/${s}/memories/preferences/a.md`), s);
		assert.equal(peerOfMemoryUri(`viking://user/alice/peers/${s}/resources/a.md`), undefined);
		assert.equal(peerOfMemoryUri(`viking://user/alice/memories/profile.md`), undefined);
		assert.equal(peerOfMemoryUri(`viking://user/alice/peers/${s}/memories/../x.md`), undefined);
	});
});

describe("connection kind", () => {
	let k: KindServer<typeof ConnectionKind>;
	afterEach(() => k.close());

	it("lets an Admin set the URL and refuses a Viewer", async () => {
		k = await start(ConnectionKind);
		const ann = await k.person("Ann");
		const connection = await k.thingIn(k.pi);
		await k.role(k.pi, connection, { kind: "person", person: ann.person }, "admin");
		await k.holding(ann, k.pi, connection, async (ref, ctx) => {
			await ref.setUrl!({ url: "https://ov.example/" }, ctx);
			await until(ref.url!, (value) => value === "https://ov.example", within("the URL", ctx));
			assert.equal(ref.hasKey!.value, false);
		});
		const bob = await k.person("Bob");
		await k.role(k.pi, connection, { kind: "person", person: bob.person }, "viewer");
		await k.holding(bob, k.pi, connection, async (ref, ctx) => {
			await until(ref.url!, (value) => value === "https://ov.example", within("the URL", ctx));
			assert.equal(ref.setUrl, undefined);
			assert.equal(ref.setApiKey, undefined);
		});
	});

	it("refuses a URL that is not http(s)", async () => {
		k = await start(ConnectionKind);
		const ann = await k.person("Ann");
		const connection = await k.thingIn(k.pi);
		await k.role(k.pi, connection, { kind: "person", person: ann.person }, "admin");
		await k.holding(ann, k.pi, connection, async (ref, ctx) => {
			await assert.rejects(() => ref.setUrl!({ url: "ftp://example" }, ctx));
		});
	});
});

describe("memory kind", () => {
	let k: KindServer<typeof MemoryKind>;
	afterEach(() => k.close());

	it("switches and configures values for an Editor, not a Viewer", async () => {
		k = await start(MemoryKind);
		const place = await k.workspace("019a-memory-test" as never);
		const ann = await k.person("Ann", place);
		const memory = await k.thingIn(place, "OpenViking memory", {});
		await k.role(place, memory, { kind: "person", person: ann.person }, "editor");
		await k.holding(ann, place, memory, async (ref, ctx) => {
			await ref.switchTool!({ tool: "capture", on: false }, ctx);
			await until(ref.disabled!, (off) => off.includes("capture"), within("the switches", ctx));
			await ref.configure!({ recallLimit: 7, memoryTypes: ["entities", "events"], captureToolSummaries: true }, ctx);
			await until(ref.recallLimit!, (value) => value === 7, within("recall limit", ctx));
			assert.deepEqual([...ref.memoryTypes!.value], ["entities", "events"]);
			assert.equal(ref.captureToolSummaries!.value, true);
			assert.equal(ref.maxContextChars!.value, 4000);
		});
	});

	it("hides editing from a Viewer", async () => {
		k = await start(MemoryKind);
		const place = await k.workspace("019a-memory-viewer" as never);
		const bob = await k.person("Bob", place);
		const memory = await k.thingIn(place, "OpenViking memory", {});
		await k.role(place, memory, { kind: "person", person: bob.person }, "viewer");
		await k.holding(bob, place, memory, async (ref, ctx) => {
			await until(ref.disabled!, (off) => Array.isArray(off), within("the switches", ctx));
			assert.equal(ref.switchTool, undefined);
			assert.equal(ref.configure, undefined);
		});
	});
});

describe("scope kind", () => {
	let k: KindServer<typeof ScopeKind>;
	afterEach(() => k.close());

	it("grants read to a Viewer and write to an Editor at its own place", async () => {
		k = await start(ScopeKind);
		const ann = await k.person("Ann");
		const scope = await k.thingIn(k.pi, "Project memory", {});
		await k.role(k.pi, scope, { kind: "person", person: ann.person }, "viewer");
		let granted = await k.granted(ann, k.pi, scope);
		assert.ok(granted.includes("read"));
		assert.ok(!granted.includes("write"));
		await k.role(k.pi, scope, { kind: "person", person: ann.person }, "editor");
		granted = await k.granted(ann, k.pi, scope);
		assert.ok(granted.includes("read"));
		assert.ok(granted.includes("write"));
	});
});
