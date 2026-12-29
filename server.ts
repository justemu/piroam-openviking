// The OpenViking plugin on the server: its kinds (Connection, Memory, Scope), its store, the worker-only memory
// service (recall, capture, remember, forget, read, commit), and cleanup when a session or a scope thing goes.
//
// The server is the only holder of the OpenViking API key (kept in Pi Secrets) and the only caller of OpenViking.
// Every recall, read, remember, forget and capture re-reads the Pi Roam things layer for the calling session and
// restricts OpenViking requests to the peer(s) the things layer lets that session use.

import { createHash } from "node:crypto";
import {
	allow,
	type Ctx,
	constant,
	defineFacet,
	deny,
	forbidden,
	type KindName,
	type PiRoamPrincipal,
	type Reference,
	reportError,
	type SessionId,
	type ThingId,
	ThingsList,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { OneThing, thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import {
	type CaptureAnswer,
	type CaptureBatch,
	type CommitAnswer,
	ConnectionKind,
	type ConnectionState,
	MemoryKind,
	OpenVikingMemory,
	OpenVikingStore,
	type ReadAnswer,
	type RecallAnswer,
	type RememberAnswer,
	type ScopeId,
	ScopeKind,
} from "./contract.ts";
import { OpenVikingClient } from "./ov-client.ts";
import { serveStore } from "./store.server.ts";

/** The prefix of every peer and OpenViking session this plugin creates. */
export const PEER_PREFIX = "piroam-";

/** A stable, safe single-segment peer id for a Pi Roam session's implicit memory scope. */
export function sessionPeer(session: SessionId): string {
	return `${PEER_PREFIX}s-${hash(session, 24)}`;
}

/** A stable, safe single-segment peer id for a scope thing. */
export function scopePeer(thing: ThingId): string {
	return `${PEER_PREFIX}t-${hash(thing, 24)}`;
}

/** A stable, safe OpenViking session id for one Pi Roam session + conversation/remember key. */
export function ovSessionId(session: SessionId, key: string): string {
	return `${PEER_PREFIX}${hash(`${session}:${key}`, 32)}`;
}

function hash(value: string, length: number): string {
	return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function clip(text: string, max: number): string {
	if (max <= 0) return "";
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

type Row = {
	readonly thing: ThingId;
	readonly kind: string;
	readonly name: string;
	readonly hidden: boolean;
	readonly available: boolean;
	readonly letIn: boolean;
	readonly ticks: readonly string[];
};

async function valueOnce<T>(watchable: Watchable<T>, ctx: Ctx<PiRoamPrincipal>): Promise<T> {
	const watched = await watchable.watch(ctx);
	try {
		return watched.value;
	} finally {
		await watched.stop();
	}
}

async function rowsOnce<R>(watchable: Watchable<{ readonly rows: readonly R[] }>, ctx: Ctx<PiRoamPrincipal>) {
	return (await valueOnce(watchable, ctx)).rows;
}

async function effectiveRows(kind: KindName, session: SessionId, ctx: Ctx<PiRoamPrincipal>): Promise<readonly Row[]> {
	const list = await ctx.get(ThingsList, { workspace: session, kind, from: "" });
	return (await rowsOnce(list.list as unknown as Watchable<{ readonly rows: readonly Row[] }>, ctx)).filter(
		(row) => !row.hidden && row.available && row.letIn !== false,
	);
}

/** The nearest memory thing in effect for `session` that its agent may use; null when none applies. */
async function activeMemory(store: Reference<typeof OpenVikingStore>, session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	const rows = await effectiveRows(MemoryKind.name, session, ctx);
	const row = rows.at(-1);
	if (row === undefined) return null;
	if (!row.ticks.includes("use") && !row.ticks.includes("read")) return null;
	const stored = await store.readMemory({ thing: row.thing }, ctx);
	return { thing: row.thing, stored };
}

async function effectiveScopes(
	session: SessionId,
	ctx: Ctx<PiRoamPrincipal>,
	tick: "read" | "write",
): Promise<readonly { thing: ThingId; name: string; peer: string }[]> {
	const rows = await effectiveRows(ScopeKind.name, session, ctx);
	return rows
		.filter((row) => row.ticks.includes(tick) || (tick === "read" && row.ticks.includes("use")))
		.map((row) => ({ thing: row.thing, name: row.name, peer: scopePeer(row.thing) }));
}

/** The peer id a viking:// memory URI belongs to, or undefined when it is outside peer memories. */
export function peerOfMemoryUri(uri: string): string | undefined {
	if (uri.includes("..") || uri.includes("?") || uri.includes("#")) return undefined;
	const match = /^viking:\/\/user\/[^/]+\/peers\/([^/]+)\/memories\/.+$/.exec(uri);
	return match?.[1];
}

function uriBelongsToPeer(uri: string, peer: string): boolean {
	return peerOfMemoryUri(uri) === peer;
}

async function clientFor(
	store: Reference<typeof OpenVikingStore>,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<OpenVikingClient> {
	const connection = await store.readConnection({}, ctx);
	if (connection.url === "" || connection.token === "") {
		throw forbidden(
			"openviking: OpenViking is not configured yet (set its URL and API key in the OpenViking settings)",
		);
	}
	const one = await ctx.get(OneThing, { kind: ConnectionKind.name });
	const connectionThing = await valueOnce(one.thing, ctx);
	const secrets = await ctx.get(Secrets, {});
	const apiKey = await withSecret(
		secrets,
		{ thing: connectionThing, token: connection.token },
		(bytes) => new TextDecoder().decode(bytes),
		ctx,
	);
	return new OpenVikingClient({ url: connection.url, apiKey });
}

async function _connectionState(
	store: Reference<typeof OpenVikingStore>,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<ConnectionState> {
	return store.readConnection({}, ctx);
}

async function recall(
	store: Reference<typeof OpenVikingStore>,
	session: SessionId,
	query: string,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<RecallAnswer> {
	const active = await activeMemory(store, session, ctx);
	if (active === null || active.stored.disabled.includes("recall")) return { memories: [] };
	// A recall is read-only and fails open when OpenViking is unreachable or unconfigured. The hook catches errors;
	// the tool reports them. Here we ask the client and let errors propagate to the caller.
	const client = await clientFor(store, ctx);
	const scopes = [
		{ name: "This session", peer: sessionPeer(session) },
		...[...(await effectiveScopes(session, ctx, "read"))].reverse().map((scope) => ({
			name: scope.name,
			peer: scope.peer,
		})),
	];
	const collected: { scope: string; uri: string; text: string; rank: number; order: number }[] = [];
	let firstError: unknown;
	let successes = 0;
	for (const [index, scope] of scopes.entries()) {
		try {
			const hits = await client.findInPeer({
				peerId: scope.peer,
				query,
				limit: active.stored.recallLimit,
			});
			successes++;
			for (const hit of hits) {
				const uri = typeof hit.uri === "string" ? hit.uri : "";
				if (uri === "" || !uriBelongsToPeer(uri, scope.peer)) continue;
				const text = String(hit.content ?? hit.abstract ?? hit.overview ?? "").trim();
				if (text === "") continue;
				const score = typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0;
				const distanceBonus = index === 0 ? 0.2 : Math.max(0, 0.05 - index * 0.01);
				collected.push({ scope: scope.name, uri, text, rank: score + distanceBonus, order: collected.length });
			}
		} catch (error) {
			firstError ??= error;
		}
	}
	if (successes === 0 && firstError !== undefined) throw firstError;
	collected.sort((a, b) => b.rank - a.rank || a.order - b.order);
	const seen = new Set<string>();
	const memories: RecallAnswer["memories"] = [];
	let budget = active.stored.maxContextChars;
	const perHit = Math.max(200, Math.min(2000, Math.floor(active.stored.maxContextChars / 2)));
	for (const hit of collected) {
		if (memories.length >= active.stored.recallLimit || budget <= 0) break;
		if (seen.has(hit.uri)) continue;
		seen.add(hit.uri);
		const text = clip(hit.text, Math.min(perHit, budget));
		if (text === "") continue;
		memories.push({ scope: hit.scope, uri: hit.uri, text });
		budget -= text.length;
	}
	return { memories };
}

async function capture(
	store: Reference<typeof OpenVikingStore>,
	session: SessionId,
	batch: CaptureBatch,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<CaptureAnswer> {
	const current = await store.bookmark({ session, conversation: batch.conversation }, ctx);
	const through = Math.max(current, batch.through);
	const messages = batch.messages.filter((message) => message.entry > current && message.entry <= through);
	const advance = async () => {
		if (through > current) {
			await store.setBookmark({ session, conversation: batch.conversation, through }, ctx);
		}
	};
	const active = await activeMemory(store, session, ctx);
	if (active === null || active.stored.disabled.includes("capture")) {
		await advance();
		return { through };
	}
	let client: OpenVikingClient;
	try {
		client = await clientFor(store, ctx);
	} catch {
		// OpenViking is not configured: keep the bookmark moving so configuring it later starts from new messages.
		await advance();
		return { through };
	}
	if (messages.length > 0) {
		const key = batch.conversation;
		let ovId = await store.ovSession({ session, key }, ctx);
		if (ovId === "") ovId = ovSessionId(session, key);
		await client.ensureSession({
			sessionId: ovId,
			memoryTypes: active.stored.memoryTypes,
			commitMessages: active.stored.commitMessages,
			commitTokens: active.stored.commitTokens,
		});
		await store.setOvSession({ session, key, ovId }, ctx);
		const peer = sessionPeer(session);
		await client.batchAddMessages(
			ovId,
			messages.map((message) => ({
				role: message.role,
				content: message.text,
				peer_id: peer,
				source_message_ids: [String(message.entry)],
			})),
		);
	}
	await advance();
	return { through };
}

async function commitSession(
	store: Reference<typeof OpenVikingStore>,
	session: SessionId,
	conversation: string,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<CommitAnswer> {
	const ovId = await store.ovSession({ session, key: conversation }, ctx);
	if (ovId === "") return { committed: false };
	let client: OpenVikingClient;
	try {
		client = await clientFor(store, ctx);
	} catch {
		return { committed: false };
	}
	const result = await client.commitSession(ovId);
	return { committed: result.committed };
}

async function remember(
	store: Reference<typeof OpenVikingStore>,
	session: SessionId,
	input: { readonly text: string; readonly scope?: ScopeId | undefined },
	ctx: Ctx<PiRoamPrincipal>,
): Promise<RememberAnswer> {
	const active = await activeMemory(store, session, ctx);
	if (active === null || !rowUseful(active.stored.disabled)) {
		throw forbidden("openviking: memory tools are not available here");
	}
	const client = await clientFor(store, ctx);
	let peer: string;
	let key: string;
	let kind: "session" | "scope";
	if (input.scope !== undefined) {
		const scopes = await effectiveScopes(session, ctx, "write");
		const scope = scopes.find((candidate) => candidate.thing === input.scope);
		if (scope === undefined) {
			throw forbidden("openviking: you may not write to that memory scope here");
		}
		peer = scope.peer;
		key = `remember:${input.scope}`;
		kind = "scope";
	} else {
		peer = sessionPeer(session);
		key = "remember:session";
		kind = "session";
	}
	// A promotion writes into its own OpenViking session (so it can commit immediately without disturbing capture).
	const promoteId = ovSessionId(session, key);
	await store.setOvSession({ session, key, ovId: promoteId }, ctx);
	await client.ensureSession({
		sessionId: promoteId,
		memoryTypes: active.stored.memoryTypes,
		commitMessages: active.stored.commitMessages,
		commitTokens: active.stored.commitTokens,
	});
	await client.batchAddMessages(promoteId, [
		{
			role: "user",
			content: `Explicit memory from Pi Roam session ${session}:\n${input.text}`,
			peer_id: peer,
		},
	]);
	await client.commitSession(promoteId);
	return { ok: true, scope: kind };
}

function rowUseful(disabled: readonly string[]): boolean {
	return !disabled.includes("tools");
}

async function readMemory(
	store: Reference<typeof OpenVikingStore>,
	session: SessionId,
	uri: string,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<ReadAnswer> {
	const active = await activeMemory(store, session, ctx);
	if (active === null || !rowUseful(active.stored.disabled)) {
		throw forbidden("openviking: memory tools are not available here");
	}
	const peer = peerOfMemoryUri(uri);
	if (peer === undefined) throw forbidden("openviking: that is not a peer memory URI");
	const allowed = new Set<string>([sessionPeer(session)]);
	for (const scope of await effectiveScopes(session, ctx, "read")) allowed.add(scope.peer);
	if (!allowed.has(peer)) throw forbidden("openviking: you may not read that memory here");
	const client = await clientFor(store, ctx);
	const text = await client.readContent(uri);
	return { text: clip(text, 50000) };
}

async function forget(
	store: Reference<typeof OpenVikingStore>,
	session: SessionId,
	uri: string,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<{ ok: boolean }> {
	const active = await activeMemory(store, session, ctx);
	if (active === null || !rowUseful(active.stored.disabled)) {
		throw forbidden("openviking: memory tools are not available here");
	}
	const peer = peerOfMemoryUri(uri);
	if (peer === undefined) throw forbidden("openviking: only memory files under a peer memory scope can be forgotten");
	const allowed = new Set<string>();
	if (peer === sessionPeer(session)) allowed.add(peer);
	for (const scope of await effectiveScopes(session, ctx, "write")) allowed.add(scope.peer);
	if (!allowed.has(peer)) throw forbidden("openviking: you may not forget memories of that scope here");
	const client = await clientFor(store, ctx);
	await client.deleteUri(uri);
	return { ok: true };
}

function workerOnly(_params: object, principal: PiRoamPrincipal) {
	return constant(
		principal.kind === "worker" ? allow({ session: principal.session }) : deny("openviking: a session's worker only"),
	);
}

export default defineFacet((host, self) => {
	serveStore(host);

	thingServer(host, ConnectionKind, {
		implement: ({ thing, self }) => {
			const store = self.get(OpenVikingStore, {});
			return {
				url: () => self.derive([store.connection], ([value]) => value.url),
				hasKey: () => self.derive([store.connection], ([value]) => value.token !== ""),
				setUrl: async ({ url }, ctx) => store.setUrl({ url }, ctx),
				setApiKey: async ({ apiKey }, ctx) => {
					const secrets = await ctx.get(Secrets, {});
					const old = (await store.readConnection({}, ctx)).token;
					const token = await secrets.put({ thing, value: new TextEncoder().encode(apiKey) }, ctx);
					await store.setToken({ token }, ctx);
					if (old !== "" && old !== token) {
						try {
							await secrets.remove({ thing, token: old }, ctx);
						} catch (error) {
							reportError("openviking: could not remove the replaced API key", error, ctx);
						}
					}
					return null;
				},
				clearApiKey: async (ctx) => {
					const secrets = await ctx.get(Secrets, {});
					const old = (await store.readConnection({}, ctx)).token;
					await store.setToken({ token: "" }, ctx);
					if (old !== "") {
						try {
							await secrets.remove({ thing, token: old }, ctx);
						} catch (error) {
							reportError("openviking: could not remove the API key", error, ctx);
						}
					}
					return null;
				},
			};
		},
	});

	thingServer(host, MemoryKind, {
		implement: ({ thing, self }) => {
			const store = self.get(OpenVikingStore, {});
			const stored = store.memories.at(thing);
			return {
				disabled: () => self.derive([stored], ([value]) => value.disabled),
				recallLimit: () => self.derive([stored], ([value]) => value.recallLimit),
				maxContextChars: () => self.derive([stored], ([value]) => value.maxContextChars),
				commitMessages: () => self.derive([stored], ([value]) => value.commitMessages),
				commitTokens: () => self.derive([stored], ([value]) => value.commitTokens),
				memoryTypes: () => self.derive([stored], ([value]) => value.memoryTypes),
				captureToolSummaries: () => self.derive([stored], ([value]) => value.captureToolSummaries),
				captureToolResults: () => self.derive([stored], ([value]) => value.captureToolResults),
				switchTool: ({ tool, on }, ctx) => store.switchMemory({ thing, tool, on }, ctx),
				configure: (change, ctx) => store.configureMemory({ thing, change }, ctx),
			};
		},
		making: async ({ thing, input }, ctx) => {
			await (await ctx.get(OpenVikingStore, {})).initMemory({ thing, input }, ctx);
		},
	});

	thingServer(host, ScopeKind, {
		implement: () => ({}),
		deleted: async (thing, ctx) => {
			try {
				const store = (await ctx.get(OpenVikingStore, {})) as Reference<typeof OpenVikingStore>;
				const client = await clientFor(store, ctx);
				await client.deleteUri(`viking://~/peers/${scopePeer(thing)}`);
			} catch (error) {
				reportError("openviking: could not delete the OpenViking peer of a removed scope", error, ctx);
			}
		},
	});

	host.serve(
		OpenVikingMemory,
		(_params, _principal, { session }, self) => {
			const store = self.get(OpenVikingStore, {});
			return {
				recall: ({ query }, ctx) => recall(store, session, query, ctx),
				bookmark: ({ conversation }, ctx) => store.bookmark({ session, conversation }, ctx),
				capture: (batch, ctx) => capture(store, session, batch, ctx),
				remember: (input, ctx) => remember(store, session, input, ctx),
				forget: ({ uri }, ctx) => forget(store, session, uri, ctx),
				read: ({ uri }, ctx) => readMemory(store, session, uri, ctx),
				commit: ({ conversation }, ctx) => commitSession(store, session, conversation, ctx),
			};
		},
		{ admit: workerOnly },
	);

	self.contribute(SessionRemoved, async (session, ctx) => {
		const store = await ctx.get(OpenVikingStore, {});
		try {
			const rows = await store.ovSessions({ session }, ctx);
			const client = await clientFor(store, ctx).catch(() => undefined);
			if (client !== undefined) {
				for (const row of rows) {
					try {
						await client.deleteSession(row.ovId);
					} catch (error) {
						reportError("openviking: could not delete an OpenViking session", error, ctx);
					}
				}
				try {
					await client.deleteUri(`viking://~/peers/${sessionPeer(session)}`);
				} catch (error) {
					reportError("openviking: could not delete the OpenViking session peer", error, ctx);
				}
			}
		} finally {
			await store.forgetSession({ session }, ctx);
		}
	});
});
