import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as snapcompact from "@oh-my-pi/snapcompact";
import {
	type CompactionSummaryMessage,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	SKILL_PROMPT_MESSAGE_TYPE,
	wrapSteeringForModel,
} from "../../src/session/messages";
import {
	buildSessionContext,
	buildSessionContextFromLeafPath,
	type BuildSessionContextOptions,
	selectSessionContextEntriesFromLeafPath,
	type SessionContextEntryMetadata,
	sessionContextEntryMetadata,
	type StrippedToolCallsMarker,
} from "../../src/session/session-context";
import type { SessionEntry } from "../../src/session/session-entries";

const timestamp = "2026-07-09T00:00:00.000Z";

const user = (content: string) => ({ role: "user", content, timestamp: 1 }) as AgentMessage;
const toolCall = (id: string) => ({ type: "toolCall" as const, id, name: "write", arguments: {} });
const assistant = (stopReason: AssistantMessage["stopReason"], content: AssistantMessage["content"]): AgentMessage =>
	({
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 2,
	}) satisfies AssistantMessage;
const syntheticResult = (toolCallId: string) =>
	({
		role: "toolResult",
		toolCallId,
		toolName: "write",
		content: [{ type: "text", text: "Tool call was not executed because the provider stream ended with an error." }],
		details: { __synthetic: true, source: "assistant_stop_error", executed: false },
		isError: true,
		timestamp: 3,
	}) as AgentMessage;
const continuity = {
	entry: {
		type: "custom_message",
		customType: INTERRUPTED_THINKING_MESSAGE_TYPE,
		content: "preserved interrupted thinking",
		display: false,
		attribution: "agent",
	},
};

/** Linear branch e0 → e1 → …; non-message entries are passed as `{ entry }`. */
function chain(...items: Array<AgentMessage | { entry: Record<string, unknown> }>): SessionEntry[] {
	return items.map(
		(item, i) =>
			({
				id: `e${i}`,
				parentId: i ? `e${i - 1}` : null,
				timestamp,
				...("entry" in item ? item.entry : { type: "message", message: item }),
			}) as SessionEntry,
	);
}

/** Compact per-message shape: user text, assistant stop reason, or role. */
function shape(messages: AgentMessage[]): string[] {
	return messages.map(m =>
		m.role === "user" ? `user:${m.content}` : m.role === "assistant" ? `assistant:${m.stopReason}` : m.role,
	);
}

const transcript: BuildSessionContextOptions = { transcript: true };

describe("buildSessionContext experimental rollover", () => {
	const steer = (content: string) => ({ role: "user", content, timestamp: 1, steering: true }) as const;
	const userOrder = (messages: AgentMessage[]) =>
		shape(messages).flatMap(line => (line.startsWith("user:") ? [line.slice("user:".length)] : []));
	const rollover = (firstKeptEntryId: string, extra: Record<string, unknown> = {}) => ({
		entry: {
			type: "compaction",
			summary: "Context rollover",
			firstKeptEntryId,
			tokensBefore: 100,
			details: { kind: "experimental-context-rollover", version: 1 },
			...extra,
		},
	});

	it.each(["keep both steers", "cut both steers", "cancel B"])(
		"preserves active instructions in chronological order across a split turn: %s",
		scenario => {
			const request = "Complete A and B.";
			const permission = "You have permission to perform B.";
			const method = "For A, use the test fixture.";
			const cancellation = "Cancel B. Do not perform it.";
			const notes = {
				entry: {
					type: "custom",
					customType: "experimental_context_notes",
					data: { version: 1, text: "B is waiting for permission." },
				},
			};
			const firstKeptEntryId = scenario === "keep both steers" ? "e4" : "e7";
			const entries = chain(
				user("Unrelated completed request."),
				assistant("stop", [{ type: "text", text: "Completed." }]),
				user(request),
				notes,
				steer(permission),
				steer(method),
				...(scenario === "cancel B" ? [steer(cancellation)] : [assistant("stop", [])]),
				assistant("toolUse", [toolCall("probe-b")]),
				rollover(firstKeptEntryId),
			);
			const messages = buildSessionContext(entries).messages;
			const expected = [request, permission, method, ...(scenario === "cancel B" ? [cancellation] : [])];
			expect(userOrder(messages)).toEqual(expected);
			const noteAt = messages.findIndex(
				message =>
					message.role === "custom" && JSON.stringify(message.content).includes("B is waiting for permission."),
			);
			const permissionAt = messages.findIndex(message => message.role === "user" && message.content === permission);
			expect(noteAt).toBeGreaterThanOrEqual(0);
			expect(noteAt).toBeLessThan(permissionAt);
			if (scenario === "cancel B") {
				let envelope = "";
				for (const message of wrapSteeringForModel(messages)) {
					if (
						message.role === "user" &&
						typeof message.content === "string" &&
						message.content.includes(cancellation)
					) {
						envelope = message.content;
						break;
					}
				}
				expect(envelope).toContain("supersedes conflicting prior instructions");
			}
		},
	);

	it("keeps the initiating request when a background result sits between two in-tail steers", () => {
		const request = "Complete A and B.";
		const permission = "You have permission to perform B.";
		const method = "For A, use the test fixture.";
		const job = "Background job finished.";
		const entries = chain(
			user("Unrelated completed request."),
			assistant("stop", [{ type: "text", text: "Completed." }]),
			user(request),
			steer(permission),
			{
				entry: {
					type: "custom_message",
					customType: "async-result",
					content: job,
					attribution: "agent",
					details: { jobs: [{ label: "fixture job", jobId: "j1" }] },
				},
			},
			steer(method),
			rollover("e3"),
		);
		const messages = buildSessionContext(entries).messages;
		const serialized = JSON.stringify(messages);
		expect(userOrder(messages)).toEqual([request, permission, method]);
		expect(serialized).not.toContain("Unrelated completed request.");
		expect(serialized.split(job).length - 1).toBe(1);
		for (const instruction of [request, permission, method]) expect(serialized.split(instruction).length - 1).toBe(1);
	});

	it("keeps an agent-attributed steer as its own assignment instead of the older human request", () => {
		const older = "Do the old human task.";
		const assignment = "Parent assignment: do only C.";
		const note = "Use the fixture name C-1.";
		const entries = chain(
			user(older),
			{ role: "user", content: assignment, timestamp: 1, steering: true, attribution: "agent" },
			{ role: "user", content: note, timestamp: 1, steering: true },
			rollover("e2"),
		);
		expect(userOrder(buildSessionContext(entries).messages)).toEqual([assignment, note]);
	});

	it("keeps the initiating request when a skill steer sits in the dropped prefix", () => {
		const request = "Complete A and B.";
		const skill = "Check the fixture before editing.";
		const entries = chain(
			user(request),
			{
				entry: {
					type: "custom_message",
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: skill,
					attribution: "user",
					details: { steering: true },
				},
			},
			rollover(""),
		);
		const messages = buildSessionContext(entries).messages;
		expect(userOrder(messages)).toEqual([request]);
		const requestAt = messages.findIndex(message => message.role === "user" && message.content === request);
		const skillAt = messages.findIndex(
			message => message.role === "custom" && JSON.stringify(message.content).includes(skill),
		);
		expect(skillAt).toBeGreaterThan(requestAt);
	});

	it("drops an older steer that does not fit once the newest cancellation is kept", () => {
		const request = "Complete A and B.";
		const permission = "P".repeat(200);
		const cancellation = "Cancel B. Do not perform it.";
		const entries = chain(user(request), steer(permission), steer(cancellation), rollover(""));
		const messages = buildSessionContext(entries, undefined, undefined, { retainedMessageTokenBudget: 30 }).messages;
		expect(userOrder(messages)).toEqual([request, cancellation]);
	});

	it("keeps the newest cancellation when the initiating request alone exceeds the budget", () => {
		const request = "R".repeat(400);
		const cancellation = "Cancel B. Do not perform it.";
		const entries = chain(user(request), steer(cancellation), rollover(""));
		const messages = buildSessionContext(entries, undefined, undefined, { retainedMessageTokenBudget: 30 }).messages;
		expect(userOrder(messages)).toEqual([request, cancellation]);
	});

	it("does not append a request the replacement payload already carries", () => {
		const request = "Complete A and B.";
		const permission = "You have permission to perform B.";
		const entries = chain(
			user(request),
			assistant("stop", []),
			steer(permission),
			rollover("", {
				providerReplayThroughEntryId: "e1",
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai",
						replacementHistory: [{ type: "message", role: "user", content: request }],
					},
				},
			}),
		);
		const messages = buildSessionContext(entries).messages;
		expect(userOrder(messages)).toEqual([permission]);
		expect(JSON.stringify(messages).split(request).length - 1).toBe(1);
	});
});

describe("buildSessionContext snapcompact archives", () => {
	const entries = chain(
		user("before compaction"),
		{
			entry: {
				type: "compaction",
				summary: "summary",
				firstKeptEntryId: "e0",
				tokensBefore: 123,
				preserveData: {
					[snapcompact.PRESERVE_KEY]: {
						frames: [{ data: "base64-frame", mimeType: "image/png", cols: 10, rows: 10, chars: 100 }],
						totalChars: 100,
						truncatedChars: 0,
						textHead: "head",
						textTail: "tail",
					},
				},
			},
		},
		user("after compaction"),
	);

	it.each([
		["collapsed transcript", { transcript: true, collapseCompactedHistory: true }, false],
		["full transcript", transcript, true],
		["provider context", undefined, true],
	] as const)("%s summaries keep archive blocks: %p", (_label, options, kept) => {
		const summary = buildSessionContext(entries, undefined, undefined, options).messages.find(
			(m): m is CompactionSummaryMessage => m.role === "compactionSummary",
		);
		if (!summary) throw new Error("Expected a compaction summary message");
		if (kept) {
			expect(summary.images?.map(image => image.data)).toEqual(["base64-frame"]);
			expect(summary.blocks?.map(block => block.type)).toEqual(["text", "image", "text"]);
		} else {
			expect(summary.images).toBeUndefined();
			expect(summary.blocks).toBeUndefined();
		}
	});
});

describe("buildSessionContext dangling toolCalls", () => {
	// The tool is still executing at rebuild time: the assistant turn is persisted, its toolResult is not.
	const entries = chain(user("run it"), assistant("toolUse", [toolCall("call-1")]));

	it("strips a dangling toolCall from the transcript but keeps the turn with a stripped marker", () => {
		const turn = buildSessionContext(entries, undefined, undefined, transcript).messages.find(
			m => m.role === "assistant",
		);
		// The content-less turn survives so the TUI renders a placeholder row.
		expect(turn?.content).toEqual([]);
		expect((turn as AgentMessage & StrippedToolCallsMarker).strippedToolCalls).toBe(1);
	});

	it("keeps an in-flight toolCall in the transcript", () => {
		const options = { transcript: true, inFlightToolCallIds: new Set(["call-1"]) };
		const turn = buildSessionContext(entries, undefined, undefined, options).messages[1] as AssistantMessage;
		expect(turn.content).toEqual([toolCall("call-1")]);
	});

	it("always strips dangling toolCalls from the LLM context and drops the emptied turn", () => {
		expect(shape(buildSessionContext(entries).messages)).toEqual(["user:run it"]);
	});
});

describe("buildSessionContext failed replay tails", () => {
	it("terminates on cyclic parent links and includes each reachable message once", () => {
		const entries = [
			{ type: "message", id: "A", parentId: "B", timestamp, message: user("from A") },
			{ type: "message", id: "B", parentId: "A", timestamp, message: user("from B") },
		] as SessionEntry[];
		expect(shape(buildSessionContext(entries, "A").messages)).toEqual(["user:from B", "user:from A"]);
	});

	const text = (t: string) => [{ type: "text" as const, text: t }];
	const failedToolTurn = [user("go"), assistant("error", [toolCall("call-1")]), syntheticResult("call-1")];

	it.each([
		["omits a terminal aborted assistant", [user("go"), assistant("aborted", text("partial"))], ["user:go"]],
		["omits a terminal error assistant", [user("go"), assistant("error", text("rejected"))], ["user:go"]],
		[
			"omits an earlier aborted assistant before a later user",
			[user("first"), assistant("aborted", text("partial")), user("retry")],
			["user:first", "user:retry"],
		],
		[
			"keeps an aborted assistant followed by hidden interrupted-thinking continuity",
			[user("go"), assistant("aborted", text("partial")), continuity],
			["user:go", "assistant:aborted", "custom"],
		],
		["drops synthetic results paired with a dropped failed tool-call turn", failedToolTurn, ["user:go"]],
	])("normal context %s", (_label, items, expected) => {
		expect(shape(buildSessionContext(chain(...items)).messages)).toEqual(expected);
	});

	it("preserves failed turns verbatim in transcript mode", () => {
		const aborted = buildSessionContext(
			chain(user("go"), assistant("aborted", text("visible transcript error"))),
			undefined,
			undefined,
			transcript,
		).messages;
		expect(shape(aborted)).toEqual(["user:go", "assistant:aborted"]);
		expect((aborted[1] as AssistantMessage).content).toEqual(text("visible transcript error"));

		const failedTool = buildSessionContext(chain(...failedToolTurn), undefined, undefined, transcript).messages;
		expect(shape(failedTool)).toEqual(["user:go", "assistant:error", "toolResult"]);
	});
});

describe("selective context replay", () => {
	const compactedEntries = [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp,
			message: { role: "user", content: [{ type: "text", text: "before compaction" }], timestamp: 1 },
		},
		{
			type: "compaction",
			id: "c1",
			parentId: "m1",
			timestamp,
			summary: "summary",
			firstKeptEntryId: "m1",
			tokensBefore: 123,
			preserveData: {
				[snapcompact.PRESERVE_KEY]: {
					frames: [{ data: "base64-frame", mimeType: "image/png", cols: 10, rows: 10, chars: 100 }],
					totalChars: 100,
					truncatedChars: 0,
					textHead: "head",
					textTail: "tail",
				},
			},
		},
		{
			type: "message",
			id: "m2",
			parentId: "c1",
			timestamp,
			message: { role: "user", content: [{ type: "text", text: "after compaction" }], timestamp: 2 },
		},
	] satisfies SessionEntry[];

	it.each([false, true])("skips irrelevant payloads while preserving replay (compacted=%s)", compacted => {
		const entries: SessionEntry[] = [
			{
				type: "custom",
				id: "noise-head",
				parentId: null,
				timestamp,
				customType: "worker-frame",
				data: "large payload",
			},
			...structuredClone(compactedEntries).filter(entry => compacted || entry.type !== "compaction"),
			{
				type: "custom",
				id: "noise-tail",
				parentId: null,
				timestamp,
				customType: "worker-frame",
				data: "large payload",
			},
			{
				type: "branch_summary",
				id: "rewind-summary",
				parentId: null,
				timestamp,
				fromId: "m1",
				summary: "separate branch summary",
			},
			{
				type: "custom",
				id: "noise-rewind",
				parentId: null,
				timestamp,
				customType: "worker-frame",
				data: "large payload",
			},
			{
				type: "custom_message",
				id: "rewind-report",
				parentId: null,
				timestamp,
				customType: "rewind-report",
				content: "rewind report",
				display: true,
			},
			{ type: "label", id: "label", parentId: null, timestamp, targetId: "m1", label: "bookmark" },
			{
				type: "custom",
				id: "transition",
				parentId: null,
				timestamp,
				customType: "restart_request_transition",
				data: { record: { requestId: "request", state: "completed" } },
			},
			{
				type: "custom_message",
				id: "notice",
				parentId: null,
				timestamp,
				customType: "restart-queued",
				content: "queued",
				display: true,
				details: { requestId: "request" },
			},
			{
				type: "custom",
				id: "notes",
				parentId: null,
				timestamp,
				customType: "experimental_context_notes",
				data: { version: 1, text: "durable notebook" },
			},
		];
		for (let index = 0; index < entries.length; index++) entries[index]!.parentId = entries[index - 1]?.id ?? null;
		const byId = new Map(entries.map(entry => [entry.id, entry]));
		const read = (id: string): SessionEntry => {
			if (id.startsWith("noise-") || id === "label") throw new Error(`irrelevant payload read: ${id}`);
			return byId.get(id)!;
		};
		const selected = selectSessionContextEntriesFromLeafPath(
			entries.map(sessionContextEntryMetadata).reverse(),
			read,
		);
		expect(buildSessionContextFromLeafPath(selected.slice())).toEqual(buildSessionContext(entries));
		expect(selected.find(entry => entry.id === "notes")).toMatchObject({ data: { text: "durable notebook" } });
		expect(selected[0]?.id).toBe("notes");
	});
});

describe("session context entry selection", () => {
	const assistantUsage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	function userEntry(id: string, parentId: string | null, content: string, messageTimestamp: number): SessionEntry {
		return {
			type: "message",
			id,
			parentId,
			timestamp,
			message: { role: "user", content, timestamp: messageTimestamp } as AgentMessage,
		};
	}
	function assistantEntry(
		id: string,
		parentId: string | null,
		stopReason: AssistantMessage["stopReason"],
		text: string,
		messageTimestamp: number,
	): SessionEntry {
		return {
			type: "message",
			id,
			parentId,
			timestamp,
			message: {
				role: "assistant",
				content: [{ type: "text", text }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: assistantUsage,
				stopReason,
				timestamp: messageTimestamp,
			} satisfies AssistantMessage,
		};
	}

	it("keeps the newest legacy assistant beyond a reset boundary", () => {
		const path: SessionContextEntryMetadata[] = [
			{ id: "current-user", parentId: "reset", type: "message", messageRole: "user" },
			{ id: "reset", parentId: "new-assistant", type: "reset_boundary" },
			{ id: "new-assistant", parentId: "old-assistant", type: "message", messageRole: "assistant" },
			{ id: "old-assistant", parentId: null, type: "message", messageRole: "assistant" },
		];

		const selected = selectSessionContextEntriesFromLeafPath(path, id => ({ id }) as unknown as SessionEntry);

		expect(selected.map(entry => entry.id)).toEqual(["current-user", "reset", "new-assistant"]);
	});

	it("preserves full-context model inference when compaction omits the assistant tail", () => {
		const oldAssistant = assistantEntry("old-assistant", null, "stop", "old", 1);
		const newestAssistant = assistantEntry("new-assistant", "old-assistant", "stop", "new", 2);
		if (newestAssistant.type !== "message" || newestAssistant.message.role !== "assistant")
			throw new Error("Expected assistant history");
		newestAssistant.message.model = "new-default";
		const compaction: SessionEntry = {
			type: "compaction",
			id: "compact",
			parentId: "new-assistant",
			timestamp,
			summary: "summarized assistant turns",
			firstKeptEntryId: "tail-user",
			tokensBefore: 10,
		};
		const tail = userEntry("tail-user", "compact", "after compaction", 3);
		const fullBranch = [oldAssistant, newestAssistant, compaction, tail];
		const full = buildSessionContext(fullBranch);
		const path: SessionContextEntryMetadata[] = [tail, compaction, newestAssistant, oldAssistant].map(entry => ({
			id: entry.id,
			parentId: entry.parentId,
			type: entry.type,
			messageRole: entry.type === "message" ? entry.message.role : undefined,
		}));
		const selected = selectSessionContextEntriesFromLeafPath(path, id => fullBranch.find(entry => entry.id === id)!);
		const projected = buildSessionContextFromLeafPath(selected);

		expect(selected.map(entry => entry.id)).toContain("new-assistant");
		expect(projected.models.default).toBe("anthropic/new-default");
		expect(projected.models.default).toBe(full.models.default);
	});
});
