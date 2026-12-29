// The OpenViking plugin on the page: the connection's settings (URL and write-only API key), the memory kind's
// switches and values, and the scope kind's page.

import { Button, Input, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { MANAGE } from "@earendil-works/pi-roam/v1/harness";
import {
	ErrorLine,
	HistoryIcon,
	type MakeProps,
	RowList,
	RowNote,
	SwitchRow,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMakeState,
	useMessages,
	useWatch,
} from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import {
	ConnectionKind,
	DEFAULT_MEMORY,
	MEMORY_TYPES,
	type MemoryInput,
	MemoryKind,
	type MemorySwitch,
	type MemoryType,
	ScopeKind,
} from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	thingPage(self, ConnectionKind, {
		title: messages.message("connectionTitle"),
		icon: HistoryIcon,
		views: [],
		configuration: true,
		settings: { component: ConnectionSettings },
	});
	thingPage(self, MemoryKind, {
		title: messages.message("memoryTitle"),
		icon: HistoryIcon,
		views: [],
		configuration: true,
		make: { component: MemoryMake },
		settings: { component: MemorySettings },
		hiddenLine: messages.message("hiddenLine"),
	});
	thingPage(self, ScopeKind, {
		title: messages.message("scopeTitle"),
		icon: HistoryIcon,
		views: [],
		configuration: true,
		make: { component: ScopeMake },
		settings: { component: ScopeSettings },
	});
	self.contribute(Translations, messages.translations);
});

/** The OpenViking connection's settings: URL, API key (write-only), and key status. */
function ConnectionSettings({ held, readOnly }: ThingSettingsProps<typeof ConnectionKind>) {
	const url = useWatch(held.can.read?.url);
	const hasKey = useWatch(held.can.read?.hasKey);
	const edit = readOnly ? undefined : held.can.edit;
	const action = useAction(held);
	const { t } = useMessages(messages);
	const [draftUrl, setDraftUrl] = useState<string>();
	const [draftKey, setDraftKey] = useState("");
	if (url === undefined || hasKey === undefined) return null;
	const saveUrl = async () => {
		if (edit === undefined || draftUrl === undefined) return;
		if (draftUrl === url) return setDraftUrl(undefined);
		const sent = draftUrl;
		const result = await action.run((ctx) => edit.setUrl({ url: sent }, ctx));
		if (result.kind === "done") setDraftUrl((now) => (now === sent ? undefined : now));
	};
	const saveKey = async () => {
		if (edit === undefined || draftKey.trim() === "") return;
		const sent = draftKey.trim();
		const result = await action.run((ctx) => edit.setApiKey({ apiKey: sent }, ctx));
		if (result.kind === "done") setDraftKey("");
	};
	const clearKey = async () => {
		if (edit === undefined || action.pending) return;
		await action.run((ctx) => edit.clearApiKey(ctx));
	};
	return (
		<Stack gap="xSmall" data-openviking-connection>
			<RowNote>{t("connectionNote")}</RowNote>
			{edit === undefined ? (
				<Text>{url === "" ? t("noKey") : url}</Text>
			) : (
				<>
					<Input
						aria-label={t("url")}
						placeholder={t("urlPlaceholder")}
						value={draftUrl ?? url}
						onChange={(event) => setDraftUrl(event.currentTarget.value)}
						onBlur={saveUrl}
					/>
					<Input
						aria-label={t("apiKey")}
						placeholder={t("keyPlaceholder")}
						type="password"
						value={draftKey}
						onChange={(event) => setDraftKey(event.currentTarget.value)}
					/>
					<Button pending={action.pending} onClick={saveKey} disabled={draftKey.trim() === ""}>
						{t("saveKey")}
					</Button>
					{hasKey ? (
						<Button pending={action.pending} onClick={clearKey}>
							{t("clearKey")}
						</Button>
					) : null}
				</>
			)}
			<Text>{hasKey ? t("hasKey") : t("noKey")}</Text>
			<ErrorLine text={action.error} />
		</Stack>
	);
}

/** The first values of a memory thing. */
const FIRST_MEMORY: MemoryInput = { ...DEFAULT_MEMORY };

/** The make form for a memory thing: the defaults (or the overridden start), then the Settings part edits it. */
function MemoryMake({ blocked, onState, prefill }: MakeProps<MemoryInput>) {
	const { t } = useMessages(messages);
	useMakeState(
		onState,
		() => ({ kind: "ready", input: { ...FIRST_MEMORY, ...(prefill as MemoryInput | undefined) } }),
		[prefill],
	);
	return blocked ? null : <RowNote>{t("memoryNote")}</RowNote>;
}

/** The make form for a scope thing. */
function ScopeMake({ blocked, onState }: MakeProps<Record<string, never>>) {
	const { t } = useMessages(messages);
	useMakeState(onState, () => ({ kind: "ready", input: {} }), []);
	return blocked ? null : <RowNote>{t("makeNote")}</RowNote>;
}

/** A scope's settings: a note explaining the thing. */
function ScopeSettings(_props: ThingSettingsProps<typeof ScopeKind>) {
	const { t } = useMessages(messages);
	return <RowNote>{t("scopeNote")}</RowNote>;
}

/** The memory kind's Settings part: switches and values. */
function MemorySettings({ held, readOnly }: ThingSettingsProps<typeof MemoryKind>) {
	const disabled = useWatch(held.can.read?.disabled);
	const recallLimit = useWatch(held.can.read?.recallLimit);
	const maxContextChars = useWatch(held.can.read?.maxContextChars);
	const commitMessages = useWatch(held.can.read?.commitMessages);
	const commitTokens = useWatch(held.can.read?.commitTokens);
	const memoryTypes = useWatch(held.can.read?.memoryTypes);
	const captureToolSummaries = useWatch(held.can.read?.captureToolSummaries);
	const captureToolResults = useWatch(held.can.read?.captureToolResults);
	const edit = readOnly ? undefined : held.can.edit;
	const flip = useAction(held);
	const settings = useAction(held);
	const { t } = useMessages(messages);
	if (
		disabled === undefined ||
		recallLimit === undefined ||
		maxContextChars === undefined ||
		commitMessages === undefined ||
		commitTokens === undefined ||
		memoryTypes === undefined ||
		captureToolSummaries === undefined ||
		captureToolResults === undefined
	)
		return null;
	const flipSwitch = (tool: MemorySwitch, on: boolean) => {
		if (edit === undefined || flip.pending) return;
		void flip.run((ctx) => edit.switchTool({ tool, on }, ctx));
	};
	const configure = (change: Parameters<NonNullable<typeof edit>["configure"]>[0]) => {
		if (edit === undefined || settings.pending) return;
		void settings.run((ctx) => edit.configure(change, ctx));
	};
	const toggleType = (type: MemoryType, on: boolean) => {
		const next = on ? [...new Set([...memoryTypes, type])] : memoryTypes.filter((each) => each !== type);
		configure({ memoryTypes: next });
	};
	return (
		<Stack gap="xxSmall" data-openviking-memory>
			<RowNote>{t("memoryNote")}</RowNote>
			<RowList data={{ "data-openviking-switches": "" }}>
				{(["recall", "capture", "tools"] as const).map((tool) => (
					<SwitchRow
						key={tool}
						checked={!disabled.includes(tool)}
						label={t(switchLabel(tool))}
						description={t(switchLine(tool))}
						onChange={edit === undefined ? undefined : (on) => flipSwitch(tool, on)}
					/>
				))}
				<SwitchRow
					key={MANAGE}
					checked={!disabled.includes(MANAGE as MemorySwitch)}
					label={t("toolManage")}
					description={t("toolManageLine")}
					onChange={edit === undefined ? undefined : (on) => flipSwitch(MANAGE as MemorySwitch, on)}
				/>
			</RowList>
			<RowNote>{t("valuesNote")}</RowNote>
			{edit === undefined ? (
				<Text>
					{t("recallLimit")}: {recallLimit} · {t("maxContextChars")}: {maxContextChars} · {t("commitMessages")}:{" "}
					{commitMessages} · {t("commitTokens")}: {commitTokens}
				</Text>
			) : (
				<>
					<NumberRow
						label={t("recallLimit")}
						value={recallLimit}
						onChange={(value) => configure({ recallLimit: value })}
					/>
					<NumberRow
						label={t("maxContextChars")}
						value={maxContextChars}
						onChange={(value) => configure({ maxContextChars: value })}
					/>
					<NumberRow
						label={t("commitMessages")}
						value={commitMessages}
						onChange={(value) => configure({ commitMessages: value })}
					/>
					<NumberRow
						label={t("commitTokens")}
						value={commitTokens}
						onChange={(value) => configure({ commitTokens: value })}
					/>
					<RowList data={{ "data-openviking-types": "" }}>
						{MEMORY_TYPES.map((type) => (
							<SwitchRow
								key={type}
								checked={memoryTypes.includes(type)}
								label={t(typeLabel(type))}
								onChange={(on) => toggleType(type, on)}
							/>
						))}
					</RowList>
					<SwitchRow
						checked={captureToolSummaries}
						label={t("toolSummaries")}
						onChange={(on) => configure({ captureToolSummaries: on })}
					/>
					<SwitchRow
						checked={captureToolResults}
						label={t("toolResults")}
						onChange={(on) => configure({ captureToolResults: on })}
					/>
				</>
			)}
			<ErrorLine text={flip.error ?? settings.error} />
		</Stack>
	);
}

function switchLabel(tool: MemorySwitch): "toolRecall" | "toolCapture" | "toolTools" | "toolManage" {
	return tool === "recall"
		? "toolRecall"
		: tool === "capture"
			? "toolCapture"
			: tool === "tools"
				? "toolTools"
				: "toolManage";
}

function switchLine(tool: MemorySwitch): "toolRecallLine" | "toolCaptureLine" | "toolToolsLine" | "toolManageLine" {
	return tool === "recall"
		? "toolRecallLine"
		: tool === "capture"
			? "toolCaptureLine"
			: tool === "tools"
				? "toolToolsLine"
				: "toolManageLine";
}

function typeLabel(
	type: MemoryType,
):
	| "memoryTypesProfile"
	| "memoryTypesPreferences"
	| "memoryTypesEntities"
	| "memoryTypesEvents"
	| "memoryTypesCases"
	| "memoryTypesTrajectories"
	| "memoryTypesExperiences" {
	switch (type) {
		case "profile":
			return "memoryTypesProfile";
		case "preferences":
			return "memoryTypesPreferences";
		case "entities":
			return "memoryTypesEntities";
		case "events":
			return "memoryTypesEvents";
		case "cases":
			return "memoryTypesCases";
		case "trajectories":
			return "memoryTypesTrajectories";
		case "experiences":
			return "memoryTypesExperiences";
	}
}

function NumberRow({
	label,
	value,
	onChange,
}: {
	readonly label: string;
	readonly value: number;
	readonly onChange: (value: number) => void;
}) {
	const [draft, setDraft] = useState<string>();
	const save = () => {
		if (draft === undefined) return;
		const parsed = Number(draft);
		if (!Number.isFinite(parsed) || parsed === value) return setDraft(undefined);
		onChange(Math.round(parsed));
		setDraft(undefined);
	};
	return (
		<Input
			aria-label={label}
			value={draft ?? String(value)}
			inputMode="numeric"
			onChange={(event) => setDraft(event.currentTarget.value)}
			onBlur={save}
		/>
	);
}
