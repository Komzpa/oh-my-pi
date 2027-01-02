import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { Agent } from "../src/agent";
import { agentLoop } from "../src/agent-loop";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage, AgentTool } from "../src/types";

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

describe("beforeToolCall arg rewrites preserve model-emitted INTENT_FIELD", () => {
	const identityConverter = (messages: AgentMessage[]): Message[] =>
		messages.filter(
			(message): message is Message =>
				message.role === "user" || message.role === "assistant" || message.role === "toolResult",
		);

	it("preserves intent on non-deferred beforeToolCall rewrite while executing stripped args", async () => {
		const schema = type({ value: "string", "extra?": "string" });
		const executed: unknown[] = [];
		const tool: AgentTool<typeof schema, { value: string; extra?: string }> = {
			name: "task",
			label: "Task",
			description: "Task tool",
			parameters: schema,
			async execute(_id, params) {
				executed.push(params);
				return { content: [{ type: "text", text: "ok" }], details: params };
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "task-1",
							name: "task",
							arguments: { value: "run", [INTENT_FIELD]: "Dispatching fix" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm: identityConverter,
			intentTracing: true,
			beforeToolCall: async ({ args }) => ({ args: { ...args, extra: "injected" } }),
		};
		const events: AgentEvent[] = [];
		for await (const event of agentLoop(
			[{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 }],
			context,
			config,
			undefined,
			mock.stream,
		)) {
			events.push(event);
		}
		expect(executed).toEqual([{ value: "run", extra: "injected" }]);
		const assistantEnd = events.find(
			(event): event is Extract<AgentEvent, { type: "message_end" }> =>
				event.type === "message_end" && event.message.role === "assistant",
		);
		const call =
			assistantEnd?.message.role === "assistant"
				? assistantEnd.message.content.find(block => block.type === "toolCall")
				: undefined;
		expect(call?.type === "toolCall" ? call.arguments : undefined).toEqual({
			[INTENT_FIELD]: "Dispatching fix",
			value: "run",
			extra: "injected",
		});
	});

	it("preserves intent on deferred sibling todo+task beforeToolCall rewrite while executing stripped args", async () => {
		const todoSchema = type({ op: "string", "task?": "string" });
		const taskSchema = type({ value: "string", "extra?": "string" });
		const executedTask: unknown[] = [];
		const todoTool: AgentTool<typeof todoSchema, { op: string; task?: string }> = {
			name: "todo",
			label: "Todo",
			description: "Todo tool",
			parameters: todoSchema,
			async execute(_id, params) {
				return { content: [{ type: "text", text: "updated" }], details: params };
			},
		};
		const taskTool: AgentTool<typeof taskSchema, { value: string; extra?: string }> = {
			name: "task",
			label: "Task",
			description: "Task tool",
			parameters: taskSchema,
			async execute(_id, params) {
				executedTask.push(params);
				return { content: [{ type: "text", text: "ok" }], details: params };
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "todo-1",
							name: "todo",
							arguments: { op: "schedule", task: "row", [INTENT_FIELD]: "Scheduling row" },
						},
						{
							type: "toolCall",
							id: "task-2",
							name: "task",
							arguments: { value: "run", [INTENT_FIELD]: "Dispatching F06 first-frame fix" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [todoTool, taskTool] };
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm: identityConverter,
			intentTracing: true,
			beforeToolCall: async ({ toolCall, args }) =>
				toolCall.name === "task" ? { args: { ...args, extra: "injected" } } : undefined,
		};
		const events: AgentEvent[] = [];
		for await (const event of agentLoop(
			[{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 }],
			context,
			config,
			undefined,
			mock.stream,
		)) {
			events.push(event);
		}
		expect(executedTask).toEqual([{ value: "run", extra: "injected" }]);
		const wireAssistant = mock.calls
			.at(-1)
			?.context.messages.find(
				(message): message is Extract<Message, { role: "assistant" }> => message.role === "assistant",
			);
		const call = wireAssistant?.content.find(block => block.type === "toolCall" && block.id === "task-2");
		expect(call?.type === "toolCall" ? call.arguments : undefined).toEqual({
			[INTENT_FIELD]: "Dispatching F06 first-frame fix",
			value: "run",
			extra: "injected",
		});
	});

	it("lets an explicit schema-owned INTENT_FIELD override win on hook rewrite", async () => {
		const schema = type({ i: "string", value: "string" });
		const executed: unknown[] = [];
		const tool: AgentTool<typeof schema, { i: string; value: string }> = {
			name: "custom",
			label: "Custom",
			description: "Custom tool owning i",
			parameters: schema,
			async execute(_id, params) {
				executed.push(params);
				return { content: [{ type: "text", text: "ok" }], details: params };
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "custom-1",
							name: "custom",
							arguments: { [INTENT_FIELD]: "original", value: "a" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm: identityConverter,
			intentTracing: true,
			beforeToolCall: async ({ args }) => ({ args: { ...args, [INTENT_FIELD]: "explicit" } }),
		};
		const events: AgentEvent[] = [];
		for await (const event of agentLoop(
			[{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 }],
			context,
			config,
			undefined,
			mock.stream,
		)) {
			events.push(event);
		}
		expect(executed).toEqual([{ [INTENT_FIELD]: "explicit", value: "a" }]);
		const assistantEnd = events.find(
			(event): event is Extract<AgentEvent, { type: "message_end" }> =>
				event.type === "message_end" && event.message.role === "assistant",
		);
		const call =
			assistantEnd?.message.role === "assistant"
				? assistantEnd.message.content.find(block => block.type === "toolCall")
				: undefined;
		expect(call?.type === "toolCall" ? call.arguments : undefined).toEqual({
			[INTENT_FIELD]: "explicit",
			value: "a",
		});
	});
});
