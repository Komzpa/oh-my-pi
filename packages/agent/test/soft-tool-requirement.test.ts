import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentContext,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	SoftToolRequirement,
} from "@oh-my-pi/pi-agent-core/types";
import type { Message, Model, ToolChoice } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createHarmonyMitigationModel, createUserMessage } from "./helpers";

const convertToLlm = (messages: AgentMessage[]): Message[] =>
	messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];

const call = (id: string, name: string, args: Record<string, unknown> = {}): MockResponse => ({
	content: [{ type: "toolCall", id, name, arguments: args }],
});

function tool(
	name: string,
	parameters: AgentTool["parameters"],
	run: (args: Record<string, string>) => void,
): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters,
		async execute(_id, args) {
			run(args as Record<string, string>);
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	} as AgentTool;
}

const emptySchema = type({});
const todoSchema = type({ op: "string" });

/**
 * A host that gates `resolve` as a soft requirement while a preview is pending, mirroring
 * coding-agent's pending invoker: `getToolChoice` peeks (never consumes) until `resolve` runs.
 */
function softResolveHarness() {
	const runs = { resolve: 0, peek: 0 };
	let pending = true;
	const reminder = createUserMessage("<system-reminder>Resolve the pending preview.</system-reminder>");
	const tools = [
		tool("resolve", emptySchema, () => {
			runs.resolve++;
			pending = false;
		}),
		tool("peek", emptySchema, () => {
			runs.peek++;
		}),
	];
	const getToolChoice = (): SoftToolRequirement | undefined =>
		pending ? { soft: true, id: "preview-1", toolName: "resolve", reminder: [reminder] } : undefined;
	return { tools, getToolChoice, reminder, runs };
}

function makeSoftResolveHarness() {
	let pendingPreview = true;
	let resolveRuns = 0;
	let peekRuns = 0;
	let readRuns = 0;
	let writeRuns = 0;
	let bashRuns = 0;
	let todoReads = 0;
	let todoRuns = 0;
	const reminder = createUserMessage("<system-reminder>Resolve the pending preview.</system-reminder>");

	const resolveTool: AgentTool<typeof emptySchema, Record<string, never>> = {
		name: "resolve",
		label: "Resolve",
		description: "Resolve the pending action",
		parameters: emptySchema,
		async execute() {
			resolveRuns++;
			pendingPreview = false;
			return { content: [{ type: "text", text: "resolved" }], details: {} };
		},
	};
	const peekTool: AgentTool<typeof emptySchema, Record<string, never>> = {
		name: "peek",
		label: "Peek",
		description: "A non-resolve detour tool",
		parameters: emptySchema,
		async execute() {
			peekRuns++;
			return { content: [{ type: "text", text: "peeked" }], details: {} };
		},
	};
	const readTool: AgentTool<typeof emptySchema, Record<string, never>> = {
		name: "read",
		label: "Read",
		description: "Read-only lookup",
		parameters: emptySchema,
		approval: "read",
		async execute() {
			readRuns++;
			return { content: [{ type: "text", text: "read" }], details: {} };
		},
	};
	const writeTool: AgentTool<typeof emptySchema, Record<string, never>> = {
		name: "write",
		label: "Write",
		description: "Write something",
		parameters: emptySchema,
		approval: "write",
		async execute() {
			writeRuns++;
			return { content: [{ type: "text", text: "written" }], details: {} };
		},
	};
	const bashTool: AgentTool<typeof emptySchema, Record<string, never>> = {
		name: "bash",
		label: "Bash",
		description: "Run a command",
		parameters: emptySchema,
		approval: "exec",
		async execute() {
			bashRuns++;
			return { content: [{ type: "text", text: "ran" }], details: {} };
		},
	};
	const todoTool: AgentTool<typeof todoSchema, Record<string, never>> = {
		name: "todo",
		label: "Todo",
		description: "Todo list",
		parameters: todoSchema,
		approval: "read",
		async execute(_id, args) {
			todoRuns++;
			if (args.op === "view") todoReads++;
			return { content: [{ type: "text", text: "viewed" }], details: {} };
		},
	};
	const getToolChoice = (): SoftToolRequirement | undefined =>
		pendingPreview ? { soft: true, id: "preview-1", toolName: "resolve", reminder: [reminder] } : undefined;

	return {
		tools: [resolveTool, peekTool, readTool, writeTool, bashTool, todoTool],
		getToolChoice,
		reminder,
		get resolveRuns() {
			return resolveRuns;
		},
		get peekRuns() {
			return peekRuns;
		},
		get readRuns() {
			return readRuns;
		},
		get writeRuns() {
			return writeRuns;
		},
		get bashRuns() {
			return bashRuns;
		},
		get todoReads() {
			return todoReads;
		},
		get todoRuns() {
			return todoRuns;
		},
	};
}

/** A `bash` tool whose `resolve …` commands satisfy a soft requirement that `satisfies` checks. */
function bashResolveHarness(extra: Partial<SoftToolRequirement> = {}) {
	const commands: string[] = [];
	let pending = true;
	const bash = tool("bash", type({ command: "string" }), ({ command }) => {
		commands.push(command);
		if (command.startsWith("resolve")) pending = false;
	});
	const getToolChoice = (): SoftToolRequirement | undefined =>
		pending
			? {
					soft: true,
					id: "preview-1",
					toolName: "bash",
					satisfies: toolCall => {
						const command = toolCall.arguments?.command;
						return toolCall.name === "bash" && typeof command === "string" && command.startsWith("resolve");
					},
					reminder: [
						createUserMessage("<system-reminder>Run `resolve` to finalize the preview.</system-reminder>"),
					],
					...extra,
				}
			: undefined;
	return { bash, getToolChoice, commands };
}

async function runLoop(
	responses: MockResponse[],
	tools: AgentTool[],
	getToolChoice: AgentLoopConfig["getToolChoice"],
	options: { mock?: MockModelOptions; model?: Model } = {},
) {
	const mock = createMockModel({ ...options.mock, responses });
	const stream = agentLoop(
		[createUserMessage("go")],
		{ systemPrompt: ["sys"], messages: [], tools },
		{ model: options.model ?? mock.model, convertToLlm, getToolChoice },
		undefined,
		mock.stream,
	);
	for await (const _ of stream);
	const messages = await stream.result();
	const resultText = (toolCallId: string) => {
		const result = messages.find(m => m.role === "toolResult" && m.toolCallId === toolCallId);
		if (result?.role !== "toolResult") throw new Error(`missing tool result for ${toolCallId}`);
		return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	};
	return { messages, resultText, toolChoices: mock.calls.map(c => c.options?.toolChoice) };
}

describe("agentLoop soft tool requirement", () => {
	it("escalates a no-action wake to any tool without disabling alternative tools", async () => {
		const h = makeSoftResolveHarness();
		let pending = true;
		const mock = createMockModel({
			responses: [
				{ content: ["Unchanged status"] },
				{ content: [{ type: "toolCall", id: "peek-1", name: "peek", arguments: {} }] },
				{ content: ["Action completed"] },
			],
		});
		const context: AgentContext = { systemPrompt: ["sys"], messages: [], tools: h.tools };
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm,
			getToolChoice: () =>
				pending
					? {
							soft: true,
							id: "stalled-wake",
							toolName: "resolve",
							escalationToolChoice: "required",
							satisfies: () => true,
							reminder: [h.reminder],
						}
					: undefined,
		};
		const stream = agentLoop([createUserMessage("continue")], context, config, undefined, mock.stream);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") pending = false;
		}
		expect(h.peekRuns).toBe(1);
		expect(h.resolveRuns).toBe(0);
		expect(mock.calls[0]?.options?.toolChoice).toBeUndefined();
		expect(mock.calls[1]?.options?.toolChoice).toBe("required");
		expect(mock.calls[1]?.context.tools?.map(tool => tool.name)).toEqual([
			"resolve",
			"peek",
			"read",
			"write",
			"bash",
			"todo",
		]);
		expect(mock.calls[2]?.options?.toolChoice).toBeUndefined();
	});
	it("never forces tool_choice when the model complies with the reminder", async () => {
		const h = softResolveHarness();
		const { messages, toolChoices } = await runLoop(
			[call("c1", "resolve"), { content: ["done"] }],
			h.tools,
			h.getToolChoice,
		);
		expect(h.runs.resolve).toBe(1);
		expect(toolChoices).toEqual([undefined, undefined]);
		// The reminder was injected exactly once (on the new requirement id).
		expect(messages.filter(m => m === h.reminder)).toHaveLength(1);
	});

	it("skips a detour batch and force-escalates resolve on the next turn", async () => {
		const h = makeSoftResolveHarness();
		const context: AgentContext = { systemPrompt: ["sys"], messages: [], tools: h.tools };
		const mock = createMockModel({
			responses: [
				// Turn 1: model ignores the reminder and calls a detour tool.
				{ content: [{ type: "toolCall", id: "p1", name: "peek", arguments: {} }] },
				// Turn 2: forced to resolve.
				{ content: [{ type: "toolCall", id: "r1", name: "resolve", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm,
			getToolChoice: h.getToolChoice,
		};

		const stream = agentLoop([createUserMessage("go")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}
		const messages = await stream.result();

		// The detour tool was NOT executed (its batch was skipped), resolve ran once.
		expect(h.peekRuns).toBe(0);
		expect(h.resolveRuns).toBe(1);
		// Turn 1 ran with auto (no bust); turn 2 was force-escalated to resolve.
		expect(mock.calls[0]?.options?.toolChoice).toBeUndefined();
		expect(mock.calls[1]?.options?.toolChoice).toEqual({ type: "tool", name: "resolve" });
		// The skipped peek call still produced a paired tool result (API pairing).
		const peekResult = messages.find(m => m.role === "toolResult" && m.toolCallId === "p1");
		expect(peekResult).toBeDefined();
		const skipText =
			peekResult?.role === "toolResult" ? peekResult.content.find(part => part.type === "text")?.text : "";
		expect(skipText).toContain("waiting for the `resolve` tool first");
		expect(skipText).toContain("Resolve the pending preview.");
		expect(skipText).not.toContain("assistant ended its turn");
		expect(peekResult?.role === "toolResult" ? peekResult.details : undefined).toMatchObject({
			source: "soft_requirement_skipped",
			waitingFor: "resolve",
		});
	});

	it("does not execute read-only detours from truncated turns while a soft requirement is pending", async () => {
		const h = makeSoftResolveHarness();
		const context: AgentContext = { systemPrompt: ["sys"], messages: [], tools: h.tools };
		const mock = createMockModel({
			responses: [
				{
					content: [{ type: "toolCall", id: "read-truncated", name: "read", arguments: {} }],
					stopReason: "length",
				},
				{ content: [{ type: "toolCall", id: "resolve-after-truncation", name: "resolve", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("go")],
			context,
			{ model: mock.model, convertToLlm, getToolChoice: h.getToolChoice },
			undefined,
			mock.stream,
		);
		for await (const _ of stream) {
			// drain
		}
		const messages = await stream.result();

		expect(h.readRuns).toBe(0);
		expect(messages.find(m => m.role === "toolResult" && m.toolCallId === "read-truncated")?.role).toBe("toolResult");
	});

	it("executes read-only detours without escalating, then satisfies the requirement", async () => {
		const h = makeSoftResolveHarness();
		const context: AgentContext = { systemPrompt: ["sys"], messages: [], tools: h.tools };
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "read1", name: "read", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "r1", name: "resolve", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("go")],
			context,
			{ model: mock.model, convertToLlm, getToolChoice: h.getToolChoice },
			undefined,
			mock.stream,
		);
		for await (const _ of stream) {
			// drain
		}

		expect(h.readRuns).toBe(1);
		expect(h.resolveRuns).toBe(1);
		expect(mock.calls[0]?.options?.toolChoice).toBeUndefined();
		expect(mock.calls[1]?.options?.toolChoice).toBeUndefined();
	});

	it("skips a read-tier tool that opts out of soft-requirement detours", async () => {
		const h = makeSoftResolveHarness();
		let yieldRuns = 0;
		const yieldLike: AgentTool<typeof emptySchema, Record<string, never>> = {
			name: "yield",
			label: "Yield",
			description: "Ends the run",
			parameters: emptySchema,
			approval: "read",
			softRequirementDetour: false,
			async execute() {
				yieldRuns++;
				return { content: [{ type: "text", text: "yielded" }], details: {} };
			},
		};
		const context: AgentContext = { systemPrompt: ["sys"], messages: [], tools: [...h.tools, yieldLike] };
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "y1", name: "yield", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "r1", name: "resolve", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("go")],
			context,
			{ model: mock.model, convertToLlm, getToolChoice: h.getToolChoice },
			undefined,
			mock.stream,
		);
		for await (const _ of stream) {
			// drain
		}

		expect(yieldRuns).toBe(0);
		expect(h.resolveRuns).toBe(1);
	});

	it("allows the todo view operation while the requirement is pending", async () => {
		const h = makeSoftResolveHarness();
		const context: AgentContext = { systemPrompt: ["sys"], messages: [], tools: h.tools };
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "todo-view", name: "todo", arguments: { op: "view" } }] },
				{ content: [{ type: "toolCall", id: "r1", name: "resolve", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("go")],
			context,
			{ model: mock.model, convertToLlm, getToolChoice: h.getToolChoice },
			undefined,
			mock.stream,
		);
		for await (const _ of stream) {
			// drain
		}

		expect(h.todoReads).toBe(1);
		expect(mock.calls[1]?.options?.toolChoice).toBeUndefined();
	});

	it("skips writes and shell execution while escalating the required tool", async () => {
		const h = makeSoftResolveHarness();
		const context: AgentContext = { systemPrompt: ["sys"], messages: [], tools: h.tools };
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "w1", name: "write", arguments: {} },
						{ type: "toolCall", id: "b1", name: "bash", arguments: {} },
						{ type: "toolCall", id: "todo-update", name: "todo", arguments: { op: "set" } },
					],
				},
				{ content: [{ type: "toolCall", id: "r1", name: "resolve", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("go")],
			context,
			{ model: mock.model, convertToLlm, getToolChoice: h.getToolChoice },
			undefined,
			mock.stream,
		);
		for await (const _ of stream) {
			// drain
		}

		expect(h.writeRuns).toBe(0);
		expect(h.bashRuns).toBe(0);
		expect(h.todoRuns).toBe(0);
		expect(h.resolveRuns).toBe(1);
		expect(mock.calls[1]?.options?.toolChoice).toEqual({ type: "tool", name: "resolve" });
	});

	it.each<[string, MockResponse, string | undefined]>([
		["a detour tool batch, skipping it", call("p1", "peek"), "p1"],
		["a bare-text turn instead of yielding", { content: ["I'll get to it later."] }, undefined],
	])("force-escalates resolve on the next turn after %s", async (_name, first, skippedCall) => {
		const h = softResolveHarness();
		const { resultText, toolChoices } = await runLoop(
			[first, call("r1", "resolve"), { content: ["done"] }],
			h.tools,
			h.getToolChoice,
		);
		expect(h.runs).toEqual({ peek: 0, resolve: 1 });
		expect(toolChoices.slice(0, 2)).toEqual([undefined, { type: "tool", name: "resolve" }]);
		// A skipped call still gets a paired tool result (API pairing).
		if (skippedCall) expect(resultText(skippedCall)).toBeTruthy();
	});

	it("uses the satisfies predicate over bare name matching for compliance", async () => {
		const h = bashResolveHarness();
		const { resultText, toolChoices } = await runLoop(
			[
				// The requirement's tool name, but a command that resolves nothing.
				call("b1", "bash", { command: "echo hi" }),
				call("b2", "bash", { command: "resolve 'preview ok'" }),
				{ content: ["done"] },
			],
			[h.bash],
			h.getToolChoice,
		);
		// The non-satisfying run was skipped, not executed.
		expect(h.commands).toEqual(["resolve 'preview ok'"]);
		// Escalation still forces the requirement's tool name.
		expect(toolChoices.slice(0, 2)).toEqual([undefined, { type: "tool", name: "bash" }]);
		expect(resultText("b1")).toBeTruthy();
	});

	it("gives a required-tool call that fails satisfies the host's notice, not a request to call that tool again", async () => {
		const h = bashResolveHarness({
			unsatisfiedNotice: toolCall => `\`${String(toolCall.arguments?.command)}\` does not finalize the preview`,
		});
		const { resultText, toolChoices } = await runLoop(
			[
				// The required tool running a command that is not `resolve`, batched with a detour.
				{
					content: [
						{ type: "toolCall", id: "b1", name: "bash", arguments: { command: 'ast_edit resolve "ok"' } },
						{ type: "toolCall", id: "p1", name: "peek", arguments: {} },
					],
				},
				call("b2", "bash", { command: 'resolve "ok"' }),
				{ content: ["done"] },
			],
			[h.bash, softResolveHarness().tools[1]!],
			h.getToolChoice,
		);
		expect(resultText("b1")).toContain('`ast_edit resolve "ok"` does not finalize the preview');
		// The detour never called the required tool, so the host's notice is not about it.
		expect(resultText("p1")).not.toContain("does not finalize the preview");
		expect(toolChoices[1]).toEqual({ type: "tool", name: "bash" });
	});

	it("answers the calls of a turn it aborts, so continuing the run never executes them", async () => {
		const h = softResolveHarness();
		const mock = createMockModel({
			responses: [
				// The reminded turn and all three forced turns call `peek` instead.
				...["p1", "p2", "p3", "p4"].map(id => call(id, "peek")),
				// The continued run resolves.
				call("r1", "resolve"),
				{ content: ["done"] },
			],
		});
		const agent = new Agent({ streamFn: mock.stream, getToolChoice: h.getToolChoice });
		agent.setTools(h.tools);

		await agent.prompt("go");
		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });

		// What an automatic retry does: drop the failed turn, then continue the agent.
		agent.replaceMessages(agent.state.messages.slice(0, -1));
		await agent.continue();
		expect(h.runs).toEqual({ peek: 0, resolve: 1 });
	});

	it("ends a turn that never meets the requirement with an error the agent loop raised, not a failed request", async () => {
		const h = softResolveHarness();
		let detours = 0;
		const mock = createMockModel({ handler: () => call(`p${++detours}`, "peek") });
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["sys"], tools: h.tools, messages: [] },
			streamFn: mock.stream,
			getToolChoice: h.getToolChoice,
		});

		await agent.prompt("go");

		expect(agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorFromAgentLoop: true,
		});
		expect(h.runs.peek).toBe(0);
	});

	it("bounds retries without forcing tool choice on a model that rejects it", async () => {
		const h = softResolveHarness();
		const mock = createMockModel({ handler: { content: ["I'll get to it later."] } });
		const model = getBundledModel("anthropic", "claude-opus-5-5")!;
		const agent = new Agent({
			initialState: { model, systemPrompt: ["sys"], tools: h.tools, messages: [] },
			streamFn: mock.stream,
			getToolChoice: h.getToolChoice,
		});

		await agent.prompt("go");

		expect(mock.calls.map(call => call.options?.toolChoice)).toEqual([undefined, undefined, undefined, undefined]);
		expect(agent.state.messages.at(-1)).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("was not satisfied after 3 retries"),
		});
	});

	it("leaves tool_choice untouched when no requirement is pending", async () => {
		const { toolChoices } = await runLoop([{ content: ["hi"] }], [], () => undefined);
		expect(toolChoices).toEqual([undefined]);
	});

	it("reuses the fetched hard tool choice across a Harmony retry instead of re-consuming getToolChoice", async () => {
		// Consuming source, like coding-agent's ToolChoiceQueue advancing its generator.
		const queue: ToolChoice[] = [{ type: "tool", name: "resolve" }];
		const { toolChoices } = await runLoop(
			[{ content: ["Some prose. analysis to=functions.edit code 大发官网"] }, { content: ["clean retry"] }],
			[],
			() => queue.shift(),
			{ mock: { provider: "openai-codex" }, model: createHarmonyMitigationModel() },
		);
		// The leaked attempt was retried with the SAME forced choice; the source advanced once.
		expect(toolChoices).toEqual([
			{ type: "tool", name: "resolve" },
			{ type: "tool", name: "resolve" },
		]);
		expect(queue).toHaveLength(0);
	});
});
