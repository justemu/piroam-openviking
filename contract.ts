// The plugin's kinds, values and the worker/server contract for OpenViking memory.
//
// Kinds:
// - `justemu.openviking.connection`: the one seeded OpenViking connection (URL + secret key in Pi Secrets).
// - `justemu.openviking.memory`: an agent tools kind (override, seeded at Pi) with switches and values for recall,
//   automatic capture and the agents' memory tools.
// - `justemu.openviking.scope`: a shared memory scope living at a place, mapped 1:1 to an OpenViking peer. Its
//   inheritance, Hide/Disable, roles and Private behaviour come from the Pi Roam things layer.
//
// A session's own implicit scope is not a thing: its peer id is derived from the session id.

import {
	admin,
	arr,
	bool,
	editor,
	type IdOf,
	int,
	keyed,
	method,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	ThingId,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { AgentTools, ConversationKey, MANAGE } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { openVikingPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

// ---------------------------------------------------------------------------
// Shared constants and schemas
// ---------------------------------------------------------------------------

/** The feature switches of an OpenViking memory thing (absent: on). */
export const MEMORY_SWITCHES = ["recall", "capture", "tools", MANAGE] as const;
export const MemorySwitch = oneOf(...MEMORY_SWITCHES);
export type MemorySwitch = (typeof MEMORY_SWITCHES)[number];
export const Disabled = arr(MemorySwitch);
export type Disabled = Static<typeof Disabled>;

/** The OpenViking memory types Pi Roam may ask OpenViking to extract. */
export const MEMORY_TYPES = [
	"profile",
	"preferences",
	"entities",
	"events",
	"cases",
	"trajectories",
	"experiences",
] as const;
export const MemoryType = oneOf(...MEMORY_TYPES);
export type MemoryType = (typeof MEMORY_TYPES)[number];
export const MemoryTypes = arr(MemoryType);

export const DEFAULT_RECALL_LIMIT = 5;
export const DEFAULT_MAX_CONTEXT_CHARS = 4000;
export const DEFAULT_COMMIT_MESSAGES = 10;
export const DEFAULT_COMMIT_TOKENS = 50000;
export const DEFAULT_MEMORY_TYPES: readonly MemoryType[] = ["profile", "preferences", "entities", "events"];

export const RecallLimit = int({ min: 1, max: 20 });
export const MaxContextChars = int({ min: 500, max: 20000 });
export const CommitMessages = int({ min: 2, max: 200 });
export const CommitTokens = int({ min: 1000, max: 1000000 });

/** A memory thing's stored values. */
export const MemoryStored = obj({
	disabled: Disabled,
	recallLimit: RecallLimit,
	maxContextChars: MaxContextChars,
	commitMessages: CommitMessages,
	commitTokens: CommitTokens,
	memoryTypes: MemoryTypes,
	captureToolSummaries: bool(),
	captureToolResults: bool(),
});
export type MemoryStored = Static<typeof MemoryStored>;

/** The defaults of a memory thing. */
export const DEFAULT_MEMORY: MemoryStored = {
	disabled: [],
	recallLimit: DEFAULT_RECALL_LIMIT,
	maxContextChars: DEFAULT_MAX_CONTEXT_CHARS,
	commitMessages: DEFAULT_COMMIT_MESSAGES,
	commitTokens: DEFAULT_COMMIT_TOKENS,
	memoryTypes: [...DEFAULT_MEMORY_TYPES],
	captureToolSummaries: false,
	captureToolResults: false,
};

/** A change of the memory thing's values: each field given replaces its own, each left out is kept. */
export const MEMORY_CHANGE_FIELDS = {
	recallLimit: opt(RecallLimit),
	maxContextChars: opt(MaxContextChars),
	commitMessages: opt(CommitMessages),
	commitTokens: opt(CommitTokens),
	memoryTypes: opt(MemoryTypes),
	captureToolSummaries: opt(bool()),
	captureToolResults: opt(bool()),
};
export const MemoryChange = obj(MEMORY_CHANGE_FIELDS);
export type MemoryChange = Static<typeof MemoryChange>;

/** The memory thing's values as `config`/`configure` answer them. */
export const MemoryValues = obj({
	recallLimit: RecallLimit,
	maxContextChars: MaxContextChars,
	commitMessages: CommitMessages,
	commitTokens: CommitTokens,
	memoryTypes: MemoryTypes,
	captureToolSummaries: bool(),
	captureToolResults: bool(),
});
export type MemoryValues = Static<typeof MemoryValues>;

/** The fields of a change of the memory thing's values, for tools' parameters too. */
export const MEMORY_INPUT_FIELDS = {
	disabled: opt(Disabled),
	...MEMORY_CHANGE_FIELDS,
};

/** A make's input for a memory thing. */
export const MemoryInput = obj(MEMORY_INPUT_FIELDS);
export type MemoryInput = Static<typeof MemoryInput>;

/** A memory thing as `config` answers it: its switches and values. */
export const MemoryConfig = obj({
	disabled: Disabled,
	recallLimit: RecallLimit,
	maxContextChars: MaxContextChars,
	commitMessages: CommitMessages,
	commitTokens: CommitTokens,
	memoryTypes: MemoryTypes,
	captureToolSummaries: bool(),
	captureToolResults: bool(),
});
export type MemoryConfig = Static<typeof MemoryConfig>;

/** The connection's public state (never the key itself). */
export const ConnectionState = obj({ url: str(), token: str() });
export type ConnectionState = Static<typeof ConnectionState>;

/** A scope thing's id, and the key of a scope id. */
export const ScopeId = str<ThingId>();
export type ScopeId = ThingId;

// ---------------------------------------------------------------------------
// Kinds
// ---------------------------------------------------------------------------

/** The one OpenViking connection, seeded at Pi. */
export const ConnectionKind = openVikingPlugin.thing("connection", {
	version: 1,
	state: { url: str(), hasKey: bool() },
	methods: {
		setUrl: method(obj({ url: str({ min: 1, max: 2000 }) })),
		setApiKey: method(obj({ apiKey: str({ min: 1, max: 4096 }) })),
		clearApiKey: method(),
	},
	ticks: {
		read: { label: messages.message("tickRead"), gives: ["url", "hasKey"], atLeast: viewer },
		edit: {
			label: messages.message("tickEdit"),
			for: "people",
			atLeast: admin,
			gives: ["read", "setUrl", "setApiKey", "clearApiKey"],
		},
	},
	input: obj({}),
	seed: { name: "OpenViking", input: {} },
});
export type ConnectionId = IdOf<typeof ConnectionKind>;

/** OpenViking memory settings for agents here and below (override: one thing per place). */
export const MemoryKind = openVikingPlugin.thing("memory", {
	implements: AgentTools,
	version: 1,
	make: { atLeast: { people: editor, agents: admin } },
	override: true,
	state: {
		disabled: Disabled,
		recallLimit: RecallLimit,
		maxContextChars: MaxContextChars,
		commitMessages: CommitMessages,
		commitTokens: CommitTokens,
		memoryTypes: MemoryTypes,
		captureToolSummaries: bool(),
		captureToolResults: bool(),
	},
	methods: {
		switchTool: method(obj({ tool: MemorySwitch, on: bool() }), Disabled),
		configure: method(MemoryChange, MemoryValues),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: [
				"disabled",
				"recallLimit",
				"maxContextChars",
				"commitMessages",
				"commitTokens",
				"memoryTypes",
				"captureToolSummaries",
				"captureToolResults",
			],
			atLeast: viewer,
		},
		use: { label: messages.message("tickUse"), for: "agents", gives: ["read"], atLeast: viewer },
		edit: {
			label: messages.message("tickEdit"),
			gives: ["read", "switchTool", "configure"],
			atLeast: { people: editor, agents: admin },
		},
	},
	input: MemoryInput,
	seed: { name: "OpenViking memory", input: {} },
});
export type MemoryId = IdOf<typeof MemoryKind>;
export const MemoryIdSchema = str<MemoryId>();

/**
 * A shared OpenViking memory scope living at a place (one thing = one peer). Reading follows Viewer; agents use it
 * through the `use` tick; writing (explicit remember/forget) follows Editor read at the place it is opened through
 * (`here`), so a session's own agents (Editor of their session) and inherited project Editors may write, while a
 * Participant invited to a session alone may not.
 */
export const ScopeKind = openVikingPlugin.thing("scope", {
	version: 1,
	make: { atLeast: { people: editor, agents: admin } },
	override: false,
	ticks: {
		read: { label: messages.message("tickRead"), atLeast: viewer },
		use: { label: messages.message("tickUse"), for: "agents", atLeast: viewer, gives: ["read"] },
		write: { label: messages.message("tickWrite"), for: "all", atLeast: editor, here: true },
	},
	input: obj({}),
});
export type ScopeThingId = IdOf<typeof ScopeKind>;

// ---------------------------------------------------------------------------
// Worker <-> server contract (OpenVikingMemory)
// ---------------------------------------------------------------------------

export const MemoryHit = obj({ scope: str(), uri: str(), text: str() });
export type MemoryHit = Static<typeof MemoryHit>;

export const RecallInput = obj({ query: str({ min: 1, max: 2000 }) });
export type RecallInput = Static<typeof RecallInput>;

export const RecallAnswer = obj({ memories: arr(MemoryHit) });
export type RecallAnswer = Static<typeof RecallAnswer>;

export const CaptureMessage = obj({
	entry: int({ min: 1 }),
	role: oneOf("user", "assistant"),
	text: str({ min: 1, max: 50000 }),
});
export type CaptureMessage = Static<typeof CaptureMessage>;

export const CaptureBatch = obj({
	conversation: ConversationKey,
	after: int({ min: 0 }),
	through: int({ min: 0 }),
	messages: arr(CaptureMessage, { max: 200 }),
});
export type CaptureBatch = Static<typeof CaptureBatch>;

export const CaptureAnswer = obj({ through: int({ min: 0 }) });
export type CaptureAnswer = Static<typeof CaptureAnswer>;

export const RememberInput = obj({
	text: str({ min: 1, max: 50000 }),
	scope: opt(ScopeId),
});
export type RememberInput = Static<typeof RememberInput>;

export const RememberAnswer = obj({ ok: bool(), scope: oneOf("session", "scope") });
export type RememberAnswer = Static<typeof RememberAnswer>;

export const ForgetInput = obj({ uri: str({ min: 1, max: 2000 }) });
export type ForgetInput = Static<typeof ForgetInput>;

export const ReadInput = obj({ uri: str({ min: 1, max: 2000 }) });
export type ReadInput = Static<typeof ReadInput>;

export const ReadAnswer = obj({ text: str() });
export type ReadAnswer = Static<typeof ReadAnswer>;

export const CommitInput = obj({ conversation: ConversationKey });
export type CommitInput = Static<typeof CommitInput>;

export const CommitAnswer = obj({ committed: bool() });
export type CommitAnswer = Static<typeof CommitAnswer>;

/** The server object a session's worker calls for recall, capture and the agents' memory tools. */
export const OpenVikingMemory = openVikingPlugin.remote("service", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({ session: SessionId }),
	methods: {
		recall: method(RecallInput, RecallAnswer),
		bookmark: method(obj({ conversation: ConversationKey }), int({ min: 0 })),
		capture: method(CaptureBatch, CaptureAnswer),
		remember: method(RememberInput, RememberAnswer),
		forget: method(ForgetInput, obj({ ok: bool() })),
		read: method(ReadInput, ReadAnswer),
		commit: method(CommitInput, CommitAnswer),
	},
});

// ---------------------------------------------------------------------------
// Server-local store contract
// ---------------------------------------------------------------------------

export const OvSessionRow = obj({ key: str(), ovId: str() });
export type OvSessionRow = Static<typeof OvSessionRow>;

export const ConnectionRow = obj({ url: str(), token: str() });
export type ConnectionRow = Static<typeof ConnectionRow>;

/** The plugin's server store (statements only; no caller checks here). */
export const OpenVikingStore = openVikingPlugin.local("store", {
	version: 1,
	params: {},
	members: {
		connection: ConnectionState,
		readConnection: method(obj({}), ConnectionState),
		setUrl: method(obj({ url: str() })),
		setToken: method(obj({ token: str() })),
		memories: keyed(MemoryStored),
		readMemory: method(obj({ thing: ThingId }), MemoryStored),
		initMemory: method(obj({ thing: ThingId, input: MemoryInput }), MemoryStored),
		updateMemory: method(obj({ thing: ThingId, change: MemoryChange }), MemoryStored),
		switchMemory: method(obj({ thing: ThingId, tool: MemorySwitch, on: bool() }), Disabled),
		configureMemory: method(obj({ thing: ThingId, change: MemoryChange }), MemoryValues),
		bookmark: method(obj({ session: SessionId, conversation: ConversationKey }), int({ min: 0 })),
		setBookmark: method(obj({ session: SessionId, conversation: ConversationKey, through: int({ min: 0 }) })),
		ovSession: method(obj({ session: SessionId, key: str() }), str()),
		setOvSession: method(obj({ session: SessionId, key: str(), ovId: str() })),
		ovSessions: method(obj({ session: SessionId }), arr(OvSessionRow)),
		forgetSession: method(obj({ session: SessionId })),
	},
});
