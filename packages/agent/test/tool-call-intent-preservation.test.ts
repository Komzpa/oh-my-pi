import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { Agent } from "../src/agent";

function createAssistantWithToolCall(args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "c1", name: "read", arguments: args }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

describe("tool_execution_start preserves model-emitted INTENT_FIELD", () => {
	it("keeps toolCall.arguments intact by reference when execution only strips intent", () => {
		const originalArgs = { path: "a.ts", [INTENT_FIELD]: "Reading state" };
		const assistant = createAssistantWithToolCall(originalArgs);
		const agent = new Agent({ initialState: { messages: [assistant] } });

		agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "read",
			args: { path: "a.ts" },
		});

		const block = (agent.state.messages[0] as AssistantMessage).content[0];
		expect(block?.type).toBe("toolCall");
		if (block?.type !== "toolCall") return;
		expect(block.arguments).toBe(originalArgs);
		expect(Object.keys(block.arguments)).toEqual(["path", INTENT_FIELD]);
		expect(block.arguments[INTENT_FIELD]).toBe("Reading state");
	});

	it("applies genuine hook rewrites while retaining model-emitted intent", () => {
		const originalArgs = { path: "a.ts", [INTENT_FIELD]: "Reading state" };
		const assistant = createAssistantWithToolCall(originalArgs);
		const agent = new Agent({ initialState: { messages: [assistant] } });

		agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "read",
			args: { path: "b.ts" },
		});

		const block = (agent.state.messages[0] as AssistantMessage).content[0];
		expect(block?.type).toBe("toolCall");
		if (block?.type !== "toolCall") return;
		expect(block.arguments).toEqual({ [INTENT_FIELD]: "Reading state", path: "b.ts" });
	});

	it("allows an explicit schema-owned intent override", () => {
		const originalArgs = { path: "a.ts", [INTENT_FIELD]: "Reading state" };
		const assistant = createAssistantWithToolCall(originalArgs);
		const agent = new Agent({ initialState: { messages: [assistant] } });

		agent.emitExternalEvent({
			type: "tool_execution_start",
			toolCallId: "c1",
			toolName: "read",
			args: { [INTENT_FIELD]: "override", path: "a.ts" },
		});

		const block = (agent.state.messages[0] as AssistantMessage).content[0];
		expect(block?.type).toBe("toolCall");
		if (block?.type !== "toolCall") return;
		expect(block.arguments).toEqual({ [INTENT_FIELD]: "override", path: "a.ts" });
	});
});
