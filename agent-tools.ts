// The memory kind's own tools for a session's agents (`make`, `config`, `switch`, `configure`), as every agent
// tools kind names them, given while the `manage` switch is on where the kind's thing is in effect.

import {
	agentTool,
	bool,
	Locate,
	NOT_ASKED,
	obj,
	oneOf,
	opt,
	type Static,
	Workspace,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	type GivenAnswer,
	getThingWith,
	inEffectAt,
	type KindToolsDeclaration,
	MAKER_NOTE,
	makeAsAgents,
	managedTools,
	noPlace,
	type SessionObjects,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	DEFAULT_MEMORY,
	Disabled,
	MEMORY_CHANGE_FIELDS,
	MEMORY_INPUT_FIELDS,
	type MemoryChange,
	MemoryConfig,
	type MemoryId,
	MemoryIdSchema,
	MemoryKind,
	type MemoryStored,
	MemorySwitch,
	MemoryValues,
} from "./contract.ts";
import { MEMORY_INSTRUCTIONS } from "./own.ts";

const Applies = oneOf("in-effect", "overridden", "not-yet", "elsewhere");

const APPLIES: Readonly<Record<GivenAnswer, Static<typeof Applies>>> = {
	last: "in-effect",
	"not-last": "overridden",
	"not-given": "not-yet",
};

const MEMORY_FROM = `\`thing\` from ${agentTool(Workspace.name, "things")} or a make's answer`;

/** The memory kind's tools for the agents, as `thingTools` takes them. */
export const MEMORY_DECLARATION: KindToolsDeclaration = {
	description:
		"OpenViking memory: recall, capture and manage long-term memories at places; turn recall, capture and memory " +
		"tools on or off for agents here and below.",
	instructions: MEMORY_INSTRUCTIONS,
	tools: (objects) => managedTools(objects.here, MemoryKind, [make(objects), config(), switchOne(), configure()]),
};

/** `make`: OpenViking memory settings at a place, starting from those in effect there. */
function make({ here, given }: SessionObjects) {
	return defineTool({
		name: "make",
		description:
			`Makes OpenViking memory settings in your session, or in a place (${WORKSPACE_FROM}; one place holds one: if one ` +
			"lives there, switch or configure it instead), starting from those in effect there; `disabled` lists the " +
			"switches off (recall, capture, tools, and manage: make, config, switch and configure), the other fields " +
			`set the values. Answers \`{ thing, applies }\`: \`in-effect\`, \`overridden\`, \`not-yet\` or \`elsewhere\`. ${MAKER_NOTE}`,
		parameters: obj({ workspace: opt(WorkspaceId), ...MEMORY_INPUT_FIELDS }),
		structuredOutputSchema: obj({ thing: MemoryIdSchema, applies: Applies }),
		execute: async ({ workspace, ...input }, _api, context) => {
			const made = await chord(async (ctx) => {
				const nearest = withTicks(await inEffectAt(here, workspace, MemoryKind, ctx), "read");
				const session = here.info.value.workspace;
				const { located } = await ctx.get(Locate, { ...NOT_ASKED, workspace: session });
				if (located.value.kind !== "ready") throw noPlace(session);
				const onPath = located.value.path.some((row) => row.workspace === (workspace ?? session));
				const base: MemoryStored =
					nearest === undefined
						? { ...DEFAULT_MEMORY, disabled: [], memoryTypes: [...DEFAULT_MEMORY.memoryTypes] }
						: {
								disabled: [...nearest.disabled.value],
								recallLimit: nearest.recallLimit.value,
								maxContextChars: nearest.maxContextChars.value,
								commitMessages: nearest.commitMessages.value,
								commitTokens: nearest.commitTokens.value,
								memoryTypes: [...nearest.memoryTypes.value],
								captureToolSummaries: nearest.captureToolSummaries.value,
								captureToolResults: nearest.captureToolResults.value,
							};
				const merged = {
					disabled: input.disabled ?? base.disabled,
					recallLimit: input.recallLimit ?? base.recallLimit,
					maxContextChars: input.maxContextChars ?? base.maxContextChars,
					commitMessages: input.commitMessages ?? base.commitMessages,
					commitTokens: input.commitTokens ?? base.commitTokens,
					memoryTypes: input.memoryTypes ?? base.memoryTypes,
					captureToolSummaries: input.captureToolSummaries ?? base.captureToolSummaries,
					captureToolResults: input.captureToolResults ?? base.captureToolResults,
				};
				return {
					thing: await makeAsAgents(
						here,
						workspace,
						MemoryKind,
						{ name: "OpenViking memory", input: merged },
						ctx,
					),
					onPath,
				};
			}, context);
			const applies = made.onPath ? APPLIES[await given(MemoryKind, made.thing, context)] : "elsewhere";
			return answered({ thing: made.thing, applies });
		},
	});
}

/** `config`: which switches memory has off and its values. */
function config() {
	return defineTool({
		name: "config",
		description: `Reads which switches OpenViking memory has off and its values (${MEMORY_FROM}).`,
		parameters: obj({ thing: MemoryIdSchema }),
		structuredOutputSchema: MemoryConfig,
		replay: "safe",
		execute: async ({ thing }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const read = await getThingWith(MemoryKind, thing as MemoryId, "read", ctx);
					return {
						disabled: [...read.disabled.value],
						recallLimit: read.recallLimit.value,
						maxContextChars: read.maxContextChars.value,
						commitMessages: read.commitMessages.value,
						commitTokens: read.commitTokens.value,
						memoryTypes: [...read.memoryTypes.value],
						captureToolSummaries: read.captureToolSummaries.value,
						captureToolResults: read.captureToolResults.value,
					};
				}, context),
			),
	});
}

/** `switch`: one switch flipped on or off, the others kept. */
function switchOne() {
	return defineTool({
		name: "switch",
		description:
			"Switches `tool` (`recall`, `capture`, `tools`, or `manage`) on (`on: true`) or off in OpenViking memory " +
			`settings you may edit (${MEMORY_FROM}); the other switches stay as they are. Answers \`{ disabled }\`.`,
		parameters: obj({ thing: MemoryIdSchema, tool: MemorySwitch, on: bool() }),
		structuredOutputSchema: obj({ disabled: Disabled }),
		execute: async ({ thing, tool, on }, _api, context) =>
			answered({
				disabled: await chord(
					async (ctx) =>
						(await getThingWith(MemoryKind, thing as MemoryId, "edit", ctx)).switchTool({ tool, on }, ctx),
					context,
				),
			}),
	});
}

/** `configure`: the values given changed, the others kept. */
function configure() {
	return defineTool({
		name: "configure",
		description:
			`Changes the values you give of OpenViking memory settings you may edit (${MEMORY_FROM}): recall limit, ` +
			"context characters, commit thresholds, memory types, and tool capture options. Answers the values now.",
		parameters: obj({ thing: MemoryIdSchema, ...MEMORY_CHANGE_FIELDS }),
		structuredOutputSchema: MemoryValues,
		execute: async ({ thing, ...change }, _api, context) =>
			answered(
				await chord(
					async (ctx) =>
						(await getThingWith(MemoryKind, thing as MemoryId, "edit", ctx)).configure(
							change as MemoryChange,
							ctx,
						),
					context,
				),
			),
	});
}
