// The plugin's server store: connection settings (URL + opaque Secrets token), per-thing memory settings,
// per-conversation capture bookmarks and the OpenViking session rows of a Pi Roam session (for cleanup).
// It checks no caller: the kinds' ticks and the server's own checks decide.

import {
	type Ctx,
	eq,
	type FacetHost,
	int,
	type PiRoamPrincipal,
	query,
	SessionId,
	str,
	type ThingId,
} from "@earendil-works/pi-roam/v1";
import {
	ConnectionState,
	DEFAULT_MEMORY,
	type Disabled,
	MEMORY_SWITCHES,
	type MemoryChange,
	type MemoryInput,
	MemoryStored,
	type MemoryValues,
	OpenVikingStore,
	type OvSessionRow,
} from "./contract.ts";
import { openVikingPlugin } from "./plugin.ts";

/** The one connection document of this Pi: empty until the owner sets it. */
const ConnectionDoc = openVikingPlugin.document("connection", {
	schema: ConnectionState,
	version: 1,
	persist: true,
	initial: () => ({ url: "", token: "" }),
	checkpointWhen: () => true,
});

/** The connection's schema (the contract exports it as a value and a type). */

/** Each memory thing's stored settings, keyed by the thing's id. */
const MemoryDocs = openVikingPlugin.document("memories", {
	schema: MemoryStored,
	version: 1,
	keyed: true,
	persist: true,
	initial: () => cloneDefaults(),
	checkpointWhen: () => true,
});

/** Each conversation's acknowledged capture bound (entry id) and the OpenViking session it belongs to. */
const Bookmarks = openVikingPlugin.table("bookmarks", {
	version: 1,
	columns: { key: str(), session: SessionId, conversation: str(), through: int() },
	key: ["key"],
	indexes: { by_session: ["session"] },
});

/** The OpenViking sessions a Pi Roam session opened (conversation captures and explicit remember sessions). */
const OvSessions = openVikingPlugin.table("ov-sessions", {
	version: 1,
	columns: { key: str(), session: SessionId, ovId: str() },
	key: ["key"],
	indexes: { by_session: ["session"] },
});

function cloneDefaults(): MemoryStored {
	return {
		...DEFAULT_MEMORY,
		disabled: [],
		memoryTypes: [...DEFAULT_MEMORY.memoryTypes],
	};
}

function rowKey(session: SessionId, conversation: string): string {
	return `${session}:${conversation}`;
}

function storedOf(input: MemoryStored): MemoryStored {
	return { ...input, disabled: [...input.disabled], memoryTypes: [...input.memoryTypes] };
}

function applyChange(target: MemoryStored, change: MemoryChange): void {
	if (change.recallLimit !== undefined) target.recallLimit = change.recallLimit;
	if (change.maxContextChars !== undefined) target.maxContextChars = change.maxContextChars;
	if (change.commitMessages !== undefined) target.commitMessages = change.commitMessages;
	if (change.commitTokens !== undefined) target.commitTokens = change.commitTokens;
	if (change.memoryTypes !== undefined) target.memoryTypes = [...change.memoryTypes];
	if (change.captureToolSummaries !== undefined) target.captureToolSummaries = change.captureToolSummaries;
	if (change.captureToolResults !== undefined) target.captureToolResults = change.captureToolResults;
}

function valuesOf(stored: MemoryStored): MemoryValues {
	return {
		recallLimit: stored.recallLimit,
		maxContextChars: stored.maxContextChars,
		commitMessages: stored.commitMessages,
		commitTokens: stored.commitTokens,
		memoryTypes: [...stored.memoryTypes],
		captureToolSummaries: stored.captureToolSummaries,
		captureToolResults: stored.captureToolResults,
	};
}

function applyInput(target: MemoryStored, input: MemoryInput): void {
	if (input.disabled !== undefined) {
		target.disabled = MEMORY_SWITCHES.filter((name) => input.disabled!.includes(name));
	}
	applyChange(target, input);
}

/** Serves the plugin's store on `host`. */
export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(OpenVikingStore, (_params, self) => {
		const connection = self.document(ConnectionDoc);
		const memories = self.document(MemoryDocs);
		const bookmarks = self.table(Bookmarks);
		const ovSessions = self.table(OvSessions);

		const readMemory = async (thing: ThingId, ctx: Ctx<PiRoamPrincipal>): Promise<MemoryStored> =>
			(await memories.get(thing, ctx)) ?? cloneDefaults();

		const writeMemory = async (
			thing: ThingId,
			change: MemoryChange,
			ctx: Ctx<PiRoamPrincipal>,
		): Promise<MemoryStored> => {
			let result = cloneDefaults();
			await memories.change(
				thing,
				(draft) => {
					applyChange(draft, change);
					result = storedOf(draft);
				},
				ctx,
			);
			return result;
		};

		return {
			connection: self.derive([connection], ([value]) => ({
				url: value.url,
				token: value.token,
			})),
			readConnection: async () => ({ url: connection.value.url, token: connection.value.token }),
			setUrl: async ({ url }, ctx) => {
				const clean = url.trim().replace(/\/+$/, "");
				if (!/^https?:\/\/[^/\s]+/i.test(clean)) {
					throw new Error("openviking: the server URL must start with http:// or https://");
				}
				await connection.change((draft) => {
					draft.url = clean;
				}, ctx);
				return null;
			},
			setToken: async ({ token }, ctx) => {
				await connection.change((draft) => {
					draft.token = token;
				}, ctx);
				return null;
			},
			memories,
			readMemory: ({ thing }, ctx) => readMemory(thing, ctx),
			initMemory: async ({ thing, input }, ctx) => {
				let result = cloneDefaults();
				await memories.change(
					thing,
					(draft) => {
						applyInput(draft, input);
						result = storedOf(draft);
					},
					ctx,
				);
				return result;
			},
			updateMemory: ({ thing, change }, ctx) => writeMemory(thing, change, ctx),
			switchMemory: async ({ thing, tool, on }, ctx): Promise<Disabled> => {
				let disabled: Disabled = [];
				await memories.change(
					thing,
					(draft) => {
						const off = MEMORY_SWITCHES.filter((name) => draft.disabled.includes(name));
						disabled = MEMORY_SWITCHES.filter((name) =>
							on ? off.includes(name) && name !== tool : name === tool || off.includes(name),
						);
						draft.disabled = [...disabled];
					},
					ctx,
				);
				return disabled;
			},
			configureMemory: async ({ thing, change }, ctx) => valuesOf(await writeMemory(thing, change, ctx)),
			bookmark: ({ session, conversation }, ctx) =>
				self.tx(async (tx) => (await tx.get(bookmarks, { key: rowKey(session, conversation) }))?.through ?? 0, ctx),
			setBookmark: ({ session, conversation, through }, ctx) =>
				self.tx(async (tx) => {
					tx.put(bookmarks, { key: rowKey(session, conversation), session, conversation, through });
					return null;
				}, ctx),
			ovSession: ({ session, key }, ctx) =>
				self.tx(async (tx) => (await tx.get(ovSessions, { key: rowKey(session, key) }))?.ovId ?? "", ctx),
			setOvSession: ({ session, key, ovId }, ctx) =>
				self.tx(async (tx) => {
					tx.put(ovSessions, { key: rowKey(session, key), session, ovId });
					return null;
				}, ctx),
			ovSessions: ({ session }, ctx) =>
				self.tx(async (tx) => {
					const page = await tx.page(
						ovSessions,
						query(OvSessions).where((row) => eq(row.session, session)),
						500,
					);
					return page.items.map(({ key, ovId }): OvSessionRow => ({ key, ovId }));
				}, ctx),
			forgetSession: ({ session }, ctx) =>
				self.tx(async (tx) => {
					const saved = await tx.page(
						bookmarks,
						query(Bookmarks).where((row) => eq(row.session, session)),
						500,
					);
					for (const row of saved.items) tx.delete(bookmarks, { key: row.key });
					const sessions = await tx.page(
						ovSessions,
						query(OvSessions).where((row) => eq(row.session, session)),
						500,
					);
					for (const row of sessions.items) tx.delete(ovSessions, { key: row.key });
					return null;
				}, ctx),
		};
	});
}
