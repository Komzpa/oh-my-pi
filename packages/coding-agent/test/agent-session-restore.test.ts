import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	INTERRUPTED_TURN_ERROR,
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createRestartQueueController } from "@oh-my-pi/pi-coding-agent/task/restart-queue";
import type { ExtensionFormDialogResult, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { isRecord, postmortem } from "@oh-my-pi/pi-utils";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-9";

const model = sonnet();
const user = (content: string): Message => ({ role: "user", content, timestamp: Date.now() });
const call = (id: string, name: string, args: Record<string, unknown>) =>
	assistantMessage(model, [{ type: "toolCall", id, name, arguments: args }]);
const abort = (overrides: Partial<AssistantMessage> = {}) =>
	assistantMessage(model, [], { stopReason: "aborted", errorMessage: INTERRUPTED_TURN_ERROR, ...overrides });
const userAbort = (overrides: Partial<AssistantMessage> = {}) =>
	abort({ errorMessage: "Interrupted by user", ...overrides });
const toolResult = (id: string, toolName: string, text: string, extra?: Partial<ToolResultMessage>): Message => ({
	role: "toolResult",
	toolCallId: id,
	toolName,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: Date.now(),
	...extra,
});
const backgrounded = (toolCallId: string, jobId: string) =>
	toolResult(toolCallId, "bash", `Backgrounded as job ${jobId}`, {
		details: { async: { state: "running", jobId, type: "bash" } },
	});
const reply = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });

/** A transcript step: a message to append, or a direct write to the manager. */
type Step = Message | ((manager: SessionManager) => void);

const signalExit = { reason: "sighup", kind: "signal", recordedAt: new Date().toISOString() };
const exit: Step = m => void m.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, signalExit);
/** The marker a session persists as a tool call starts running. */
const startMarker =
	(toolCallId: string, toolName: string): Step =>
	m =>
		void m.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId,
			toolName,
			startedAt: new Date().toISOString(),
		});
const quit: Step = m =>
	void m.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { ...signalExit, reason: "quit", kind: "normal" });
/** An eval state snapshot persisted as a custom message. */
const snapshot: Step = m =>
	void m.appendMessage({
		role: "custom",
		customType: EVAL_STATE_CONTEXT_TYPE,
		content: "<system-reminder>eval</system-reminder>",
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	});
/** An eval state snapshot persisted as a custom message entry. */
const snapshotEntry: Step = m =>
	void m.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "<system-reminder>eval</system-reminder>", false);
const extensionPrompt: Step = m => void m.appendCustomMessageEntry("extension-prompt", "check the build", true);
/** The records resume-time exit recovery (sdk.ts) closes a cut-off turn with. */
const recover: Step = m => {
	const branch = m.getBranch();
	const closing = createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true });
	if (!closing) throw new Error("Expected an unfinished turn to close");
	for (const result of createInterruptedToolResults(branch)) m.appendMessage(result);
	m.appendMessage(closing);
};
const answered: Step[] = [user("say hi"), assistantMessage(model, [{ type: "text", text: "hi" }])];

function transcript(...steps: Step[]): SessionManager {
	const manager = SessionManager.inMemory();
	for (const step of steps) {
		if (typeof step === "function") step(manager);
		else manager.appendMessage(step);
	}
	return manager;
}

const probeSchema = type({ value: "string" });

/** A `probe` tool handing each run's `value` to `run`. */
function probeTool(run: (value: string, signal?: AbortSignal) => unknown): AgentTool {
	const tool: AgentTool<typeof probeSchema, { value: string }> = {
		name: "probe",
		label: "Probe",
		description: "Probe tool",
		parameters: probeSchema,
		async execute(_toolCallId, params, signal) {
			await run(params.value, signal);
			return { content: [{ type: "text", text: `ok:${params.value}` }], details: params };
		},
	};
	return tool as AgentTool;
}

function asyncResultText(session: AgentSession): string | undefined {
	const msg = session.agent.state.messages.find(m => m.role === "custom" && m.customType === "async-result");
	return msg?.role === "custom" ? String(msg.content) : undefined;
}

async function restoreAndSettle(session: AgentSession) {
	await expect(session.restoreInterruptedTurn()).resolves.toBe(true);
	await session.waitForIdle();
}

function appendRestartTransitions(sessionManager: SessionManager, requestId: string, afterQueued?: () => void): void {
	const sessionId = sessionManager.getSessionId();
	const requestedAt = Date.now();
	sessionManager.appendCustomMessageEntry(
		"restart-queued",
		`Restart ${requestId} is queued. Do not start another model turn until it completes.`,
		true,
		{ requestId, state: "queued" },
	);
	for (const [index, state] of ["queued", "draining", "checkpointed", "restarting"].entries()) {
		const updatedAt = requestedAt + index;
		sessionManager.appendCustomEntry("restart_request_transition", {
			version: 1,
			identity: { instanceId: "before-restart", sessionId, generation: 1 },
			record: {
				version: 1,
				requestId,
				sessionId,
				state,
				requestedAt,
				updatedAt,
				rootWasRunning: false,
			},
		});
		if (state === "queued") afterQueued?.();
	}
}

describe("AgentSession.restoreInterruptedTurn (omp --restore)", () => {
	const harness = useSessionHarness();

	let session: AgentSession | undefined;

	beforeAll(async () => {
		await initTheme(false);
	});

	function assistant(
		targetModel: Model,
		extra: {
			content?: AssistantMessage["content"];
			stopReason?: AssistantMessage["stopReason"];
			errorMessage?: string;
		} = {},
	): AssistantMessage {
		return assistantMessage(targetModel, extra.content ?? [], {
			...(extra.stopReason !== undefined ? { stopReason: extra.stopReason } : {}),
			...(extra.errorMessage !== undefined ? { errorMessage: extra.errorMessage } : {}),
		});
	}

	function reopen(
		_model: Model,
		persisted: Message[],
		tools: AgentTool[] = [],
		responses: MockHandler[] = [],
		toolSession?: ToolSession,
		modelInputs?: string[],
	) {
		return open(transcript(...persisted), tools, responses, toolSession, modelInputs);
	}

	/** A session over `sessionManager`'s transcript as `--resume` builds it, its model answering from `responses`. */
	function open(
		sessionManager: SessionManager,
		tools: AgentTool[] = [],
		responses: MockHandler[] = [],
		toolSession?: ToolSession,
		modelInputs?: string[],
	) {
		const wrappedResponses = modelInputs
			? responses.map((response): MockHandler => (context, options) => {
					modelInputs.push(JSON.stringify(context.messages));
					return typeof response === "function" ? response(context, options) : response;
				})
			: responses;
		const created = harness.create({
			sessionManager,
			tools,
			messages: sessionManager.buildSessionContext().messages,
			mock: { responses: wrappedResponses },
			settings: { "compaction.enabled": false, "retry.enabled": false },
			evalToolSession: toolSession,
			agentId: toolSession?.getAgentId?.() ?? undefined,
			ownedAsyncJobManager:
				toolSession?.asyncJobManager instanceof AsyncJobManager ? toolSession.asyncJobManager : undefined,
		});
		created.session.subscribe(() => {});
		return created;
	}

	const toolSessionWith = (extra: Partial<ToolSession>): ToolSession => ({
		cwd: harness.dir.path(),
		hasUI: false,
		settings: Settings.isolated({ "launch.enabled": false }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		...extra,
	});

	/** A `wait` tool over a fresh job manager, recording the text of its last result. */
	function waitHarness() {
		const manager = new AsyncJobManager({});
		const toolSession = toolSessionWith({ getAgentId: () => "main", asyncJobManager: manager });
		let replayedText = "";
		const waitTool = new WaitTool(toolSession);
		const executeWait = waitTool.execute.bind(waitTool);
		waitTool.execute = async (toolCallId, params, signal, onUpdate) => {
			const result = await executeWait(toolCallId, params, signal, onUpdate);
			replayedText = result.content.find(block => block.type === "text")?.text ?? "";
			return result;
		};
		return { manager, toolSession, tools: [waitTool as AgentTool], replayedText: () => replayedText };
	}

	/** A wait harness plus a session restoring a turn exit recovery closed in `wait` after backgrounding `command` as bg_1. */
	function openWait(command: string, responses: MockHandler[], ...between: Step[]) {
		const wait = waitHarness();
		const sessionManager = transcript(
			user("run"),
			call("call_bash", "bash", { command }),
			backgrounded("call_bash", "bg_1"),
			...between,
			call("call_wait", "wait", {}),
			recover,
		);
		return { ...wait, ...open(sessionManager, wait.tools, responses, wait.toolSession) };
	}

	/** Runs `prompt` in a session persisted to disk, stops it with `stop` once `started` settles, and returns its file. */
	async function runAndStop(
		prompt: string,
		tools: AgentTool[],
		responses: MockHandler[],
		started: Promise<void>,
		stop: (session: AgentSession) => Promise<void>,
	): Promise<string> {
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const { session } = open(sessionManager, tools, responses);
		const running = session.prompt(prompt).catch(() => {});
		await started;
		await stop(session);
		await running;
		return sessionManager.getSessionFile()!;
	}

	const reopenFile = async (file: string, tools?: AgentTool[], responses?: MockHandler[]) =>
		open(await SessionManager.open(file), tools, responses);

	const largeHeredoc = `cat <<'EOF'\n${"echo payload-line\n".repeat(1_200)}EOF_SENTINEL\nEOF`;

	it("goes on with a turn a crash cut off before its tool call started, running the call", async () => {
		const executed: string[] = [];
		// The process died before `probe` started: no start marker, no tool result, no session_exit record.
		const { session, mock } = open(
			transcript(user("run the probe"), call("call_1", "probe", { value: "again" })),
			[probeTool(v => executed.push(v))],
			[reply("done after restore")],
		);
		await restoreAndSettle(session);
		expect(executed).toEqual(["again"]);
		expect(mock.calls.length).toBe(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "done after restore" }] });
	});

	it.each([
		// A crash while `probe` ran: no tool result, no session_exit record.
		{ label: "a crash cut off", steps: [] },
		// The call took its own process down, which still persisted the call's result (an error) and the abort.
		{
			label: "its own process exit cut off",
			steps: [exit, toolResult("call_1", "probe", "raw output", { isError: true }), abort()],
		},
	])("never runs a call that started again after $label: the model answers from its outcome", async ({ steps }) => {
		const executed: string[] = [];
		const { session, mock } = open(
			transcript(
				user("run the probe"),
				call("call_1", "probe", { value: "again" }),
				startMarker("call_1", "probe"),
				...steps,
			),
			[probeTool(v => executed.push(v))],
			[reply("checked the outcome")],
		);
		await restoreAndSettle(session);
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "checked the outcome" }] });
	});

	it("names subagents going on as background jobs instead of running their cut-off spawning call again", async () => {
		const executed: string[] = [];
		const { session, mock } = open(
			transcript(user("fan out"), call("call_1", "probe", { value: "spawn" })),
			[probeTool(v => executed.push(v))],
			[reply("waiting on Cut")],
		);
		await expect(session.restoreInterruptedTurn({ call_1: ["Cut"], call_old: ["Stale"] })).resolves.toBe(true);
		await session.waitForIdle();
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
		const sent = JSON.stringify(mock.calls[0]!.context.messages);
		expect(sent).toContain("`Cut`");
		expect(sent).not.toContain("Stale");
	});

	it("reports an unfinished background bash job, its label bounded, with unknown outcome to wait and proc without preempting tool replay", async () => {
		const { manager, toolSession, replayedText, session, mock } = openWait(largeHeredoc, [reply("done")]);
		await restoreAndSettle(session);

		const label = manager.getJob("bg_1")?.label ?? "";
		expect(label).toMatch(/^[^\n]{117}\.\.\.$/);
		const proc = await new ProcProtocolHandler().resolve(parseInternalUrl("proc://bg_1"), { session: toolSession });
		for (const text of ["bg_1", "Previous OMP process exited", "outcome is unknown", "verify before rerunning"]) {
			expect(replayedText()).toContain(text);
			expect(proc.content).toContain(text);
		}
		expect(proc.content).toContain("bg_1 [bash] — failed");
		expect(replayedText()).toContain(`Label: ${label}`);
		expect(proc.content).toContain(label);
		expect(`${replayedText()}${proc.content}`).not.toContain("EOF_SENTINEL");
		expect(replayedText()).not.toContain("Nothing to wait for");
		expect(mock.calls.length).toBe(1);
		expect(asyncResultText(session)).toBeUndefined();

		manager.evictCompletedJobs();
		const nextId = manager.register("bash", "next command", async () => "done");
		expect(nextId).toBe("next-command");
		await manager.getJob(nextId)?.promise;
	});

	it("replays a cut-off tool batch before delivering orphaned bash jobs' batched async-result with bounded labels", async () => {
		const executed: string[] = [];
		const { manager, toolSession } = waitHarness();
		const batch = open(
			transcript(
				user("run two background jobs and probe"),
				assistantMessage(model, [
					{ type: "toolCall", id: "call_bash_1", name: "bash", arguments: { command: largeHeredoc } },
					{ type: "toolCall", id: "call_bash_2", name: "bash", arguments: { command: "sleep 60" } },
				]),
				backgrounded("call_bash_1", "bg_1"),
				backgrounded("call_bash_2", "bg_2"),
				call("call_probe", "probe", { value: "again" }),
				recover,
			),
			[probeTool(v => executed.push(v))],
			[reply("probe done"), reply("noted batch")],
			toolSession,
		);
		await restoreAndSettle(batch.session);
		expect(executed).toEqual(["again"]);
		const batchText = asyncResultText(batch.session);
		expect(batchText).toContain("outcome is unknown");
		expect(batchText).toContain(`── Job bg_1 (${manager.getJob("bg_1")?.label}) ──`);
		expect(batchText).toContain("── Job bg_2 (sleep 60) ──");
		expect(batchText).not.toContain("EOF_SENTINEL");
	});

	it("does not publish lost bash jobs when restoreInterruptedTurn declines without a model", async () => {
		const { manager, session } = openWait("sleep 60", []);
		session.agent.state.model = undefined as unknown as typeof model;
		await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
		expect(manager.getJob("bg_1")).toBeUndefined();
	});

	it("does not turn an already delivered bash result into a process-exit failure", async () => {
		const { manager, replayedText, session } = openWait(
			"sleep 1",
			[reply("done")],
			m =>
				void m.appendCustomMessageEntry("async-result", "Background job bg_1 completed", true, {
					jobs: [{ jobId: "bg_1", type: "bash", status: "completed", label: "sleep 1" }],
				}),
		);
		await restoreAndSettle(session);
		expect(replayedText()).toContain("Nothing to wait for");
		expect(manager.getJob("bg_1")).toBeUndefined();
	});

	it("goes on with a turn exit recovery closed when the eval state snapshot follows it (#16195)", async () => {
		const executed: string[] = [];
		// Eval history makes the reopened session persist an eval state snapshot right
		// after the turn the previous process's exit cut off and resume recovery closed.
		const { session, mock } = open(
			transcript(
				user("eval something"),
				call("call_eval", "eval", { code: "1" }),
				toolResult("call_eval", "eval", "1"),
				assistantMessage(model, [{ type: "text", text: "evaluated" }]),
				user("run the probe"),
				call("call_1", "probe", { value: "again" }),
				recover,
			),
			[probeTool(v => executed.push(v))],
			[reply("done")],
			toolSessionWith({ getEvalSessionId: () => "restore-eval-state" }),
		);
		const tail = session.sessionManager.getBranch().at(-1);
		expect(tail?.type === "custom_message" && tail.customType).toBe("eval-state-context");
		// The idle "F5 to Retry" row sees the closed turn through the snapshot too.
		expect(session.hasAbortedToolCallTail).toBe(true);

		await restoreAndSettle(session);
		expect(executed).toEqual(["again"]);
		expect(mock.calls.length).toBe(1);
	});

	it.each([
		// Lifecycle teardown of a running revived agent: the dispose itself cuts the request off.
		{ label: "process-exit dispose", reason: postmortem.Reason.EXIT, restored: true },
		// A host ending the process (a terminal restarting its panes, a closed pty).
		{ label: "SIGTERM dispose", reason: postmortem.Reason.SIGTERM, restored: true },
		{ label: "SIGHUP dispose", reason: postmortem.Reason.SIGHUP, restored: true },
		{ label: "SIGINT dispose", reason: postmortem.Reason.SIGINT, restored: false },
		// Task executor on manager shutdown: the run aborts first, then its session is released.
		{ label: "shutdown abort, then exit dispose", reason: postmortem.Reason.EXIT, abortFirst: true, restored: true },
		{ label: "normal quit", reason: undefined, restored: false },
	])("restores a request only a shutdown cut off: $label", async ({ reason, abortFirst, restored }) => {
		const requested = Promise.withResolvers<void>();
		const hanging = () => {
			requested.resolve();
			return { delayMs: 60_000, content: ["never streamed"] };
		};
		const file = await runAndStop("work", [], [hanging], requested.promise, async first => {
			if (abortFirst) await first.abort({ reason: INTERRUPTED_TURN_ERROR });
			await first.dispose(reason ? { reason } : undefined);
		});
		const { session, mock } = await reopenFile(file, [], [reply("done")]);
		expect(await session.restoreInterruptedTurn()).toBe(restored);
		await session.waitForIdle();
		expect(mock.calls.length).toBe(restored ? 1 : 0);
	});

	it("goes on again with a restored turn a second shutdown cut off, never running its started call again", async () => {
		let runs = 0;
		const started = Promise.withResolvers<void>();
		const hang = probeTool(async (_value, signal) => {
			runs++;
			started.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			throw new Error("probe aborted");
		});
		const probeCall = { content: [{ type: "toolCall" as const, name: "probe", arguments: { value: "again" } }] };
		const file = await runAndStop("run the probe", [hang], [probeCall], started.promise, first =>
			first.dispose({ reason: postmortem.Reason.EXIT }),
		);

		// The restored turn asks the model about the cut-off call's outcome, and the next shutdown cuts that request off.
		const requested = Promise.withResolvers<void>();
		const hanging = () => {
			requested.resolve();
			return { delayMs: 60_000, content: ["never streamed"] };
		};
		const { session: second } = await reopenFile(file, [hang], [hanging]);
		await expect(second.restoreInterruptedTurn()).resolves.toBe(true);
		await requested.promise;
		await second.dispose({ reason: postmortem.Reason.EXIT });

		const executed: string[] = [];
		const { session: third, mock } = await reopenFile(file, [probeTool(v => executed.push(v))], [reply("done")]);
		await restoreAndSettle(third);
		expect(runs).toBe(1);
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
	});

	for (const recovery of ["legacy", "legacy-text", "resume", "restore", "rolling"] as const) {
		it(`reopens an unanswered ask on ${recovery}, preserving completed siblings and one answer across restart`, async () => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const html =
				'<form><label>Deploy where?<select name="deploy"><option>Here</option><option>There</option></select></label></form>';
			const input =
				recovery === "legacy-text"
					? { questions: [{ id: "deploy", question: "Deploy where?" }] }
					: recovery === "legacy"
						? {
								questions: [
									{
										id: "deploy",
										question: "Deploy where?",
										options: [{ label: "Here" }, { label: "There" }],
									},
								],
							}
						: { html };
			const persisted: Message[] = [
				{ role: "user", content: "choose", timestamp: Date.now() },
				assistant(model, {
					stopReason: "toolUse",
					content: [
						{ type: "toolCall", id: "completed", name: "probe", arguments: {} },
						{ type: "toolCall", id: "original_ask", name: "ask", arguments: input },
					],
				}),
				{
					role: "toolResult",
					toolCallId: "completed",
					isError: false,
					toolName: "probe",
					content: [{ type: "text", text: "already done" }],
					timestamp: Date.now(),
				},
			];
			const reopened = reopen(model, persisted, [], [{ content: ["accepted"], stopReason: "stop" }]);
			// SDK resume closes the crashed turn before interactive startup.
			reopened.session.sessionManager.appendCustomEntry("recovery-neighbour", { keep: "original" });
			const branch = reopened.session.sessionManager.getBranch();
			for (const result of createInterruptedToolResults(branch))
				reopened.session.sessionManager.appendMessage(result);
			reopened.session.sessionManager.appendMessage(
				createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true })!,
			);
			const shown: unknown[] = [];
			const ui = {
				formDialog: async (requested: string) => {
					expect(await reopened.session.restorePendingAsk(ui)).toBe(false);
					shown.push(requested);
					return { data: { deploy: "There" } };
				},
			} as unknown as ExtensionUIContext;
			const restored =
				recovery === "resume"
					? await reopened.session.restorePendingAsk(ui)
					: (await reopened.session.restorePendingAsk(ui)) || (await reopened.session.restoreInterruptedTurn());
			expect(restored).toBe(true);
			await reopened.session.waitForIdle();
			expect(reopened.mock.calls).toHaveLength(1);
			expect(
				reopened.session.sessionManager
					.getBranchView()
					.some(entry => entry.type === "custom" && entry.customType === "recovery-neighbour"),
			).toBe(true);
			expect(shown).toHaveLength(1);
			expect(JSON.stringify(shown)).toContain("Deploy where?");
			if (recovery !== "legacy-text") {
				expect(JSON.stringify(shown)).toContain("Here");
				expect(JSON.stringify(shown)).toContain("There");
			}
			const messages = reopened.session.sessionManager.buildSessionContext({ transcript: true }).messages;
			const answers = messages.filter(
				message => message.role === "toolResult" && message.toolCallId === "original_ask",
			);
			expect(answers).toHaveLength(1);
			expect(JSON.stringify(answers)).toContain("There");
			expect(
				messages.filter(message => message.role === "toolResult" && message.toolCallId === "completed"),
			).toHaveLength(1);
			await reopened.session.dispose();
			const rawMessages = reopened.session.sessionManager
				.getBranchView()
				.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
			const again = reopen(model, rawMessages as Message[], [], []);
			expect(await again.session.restorePendingAsk(ui)).toBe(false);
			expect(shown).toHaveLength(1);
			await again.session.dispose();
			const cancelled = reopen(
				model,
				[
					...persisted,
					{
						role: "toolResult",
						toolName: "ask",
						toolCallId: "original_ask",
						content: [{ type: "text", text: "Ask tool was cancelled by the user" }],
						isError: true,
						timestamp: Date.now(),
					},
				],
				[],
				[],
			);
			expect(await cancelled.session.restorePendingAsk(ui)).toBe(false);
			expect(shown).toHaveLength(1);
		});
	}

	it.each(["html", "legacy"] as const)(
		"restores a %s form before restart continuation, preserving saved images and sending unanswered fields as chat",
		async format => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const html =
				'<form><label>Which region?<select name="region"><option>east</option><option>west</option></select></label><label>Which version?<input name="version"></label></form>';
			const input =
				format === "html"
					? { html }
					: {
							questions: [
								{ id: "region", question: "Which region?", options: [{ label: "east" }, { label: "west" }] },
								{
									id: "version",
									question: "Which version?",
									options: [{ label: "stable" }, { label: "canary" }],
								},
							],
						};
			const image: ImageContent = { type: "image", data: "AQID", mimeType: "image/png" };
			const submittedAnswer = format === "html" ? "3.14" : "Other: 3.14";
			const askCallId = "async-ask-call";
			const dialog = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
			const shown: string[] = [];
			const dialogOptions: unknown[] = [];
			const ui = {
				askDialog: () => {
					throw new Error("Legacy question API must not open");
				},
				formDialog: (requested: string, options: unknown) => {
					shown.push(requested);
					dialogOptions.push(options);
					return dialog.promise;
				},
			} as unknown as ExtensionUIContext;
			const modelInputs: string[] = [];
			const { session: restored } = reopen(
				model,
				[
					{ role: "user", content: "choose deployment", timestamp: Date.now() },
					assistant(model, {
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: askCallId, name: "ask", arguments: input }],
					}),
					{
						role: "toolResult",
						toolCallId: askCallId,
						toolName: "ask",
						content: [{ type: "text", text: "Pending question; reply in this session's chat" }],
						details: { pending: { id: askCallId, sessionId: "old-instance", ...input } },
						isError: false,
						timestamp: Date.now(),
					},
					assistant(model, { stopReason: "stop" }),
					{
						role: "user",
						content: [{ type: "text", text: `Answer to ${askCallId} [region]: east` }, image],
						timestamp: Date.now(),
					},
					assistant(model, {
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: "later-probe", name: "probe", arguments: {} }],
					}),
					{
						role: "toolResult",
						toolCallId: "later-probe",
						toolName: "probe",
						content: [{ type: "text", text: "probe complete" }],
						isError: false,
						timestamp: Date.now(),
					},
					assistant(model, { content: [{ type: "text", text: "later work complete" }] }),
				],
				[],
				[{ content: ["resumed with the answer"], stopReason: "stop" }],
				undefined,
				modelInputs,
			);
			const sessionId = restored.sessionManager.getSessionId();
			appendRestartTransitions(restored.sessionManager, "restart-ask-1");
			let pending = false;
			let pendingAskRestore: Promise<boolean> | undefined;
			const controller = createRestartQueueController({
				session: restored,
				identity: () => ({ instanceId: "new-instance", sessionId, generation: 2 }),
				restart: async () => {},
				restorePendingAsk: onAnswered => {
					pendingAskRestore = restored.restorePendingAsk(ui, onAnswered, () => {
						pending = true;
					});
					return pending;
				},
			});

			try {
				await controller.restore();
				expect(pending).toBe(true);
				expect(shown).toHaveLength(1);
				if (format === "html") expect(shown).toEqual([html]);
				else {
					expect(shown[0]).toContain("Which region?");
					expect(shown[0]).toContain('name="version"');
					const version = parseHtmlForm(shown[0]!).fields.find(field => field.name === "version");
					expect(version?.kind === "choice" && version.other).toBe(true);
				}
				expect(dialogOptions).toEqual([{}]);
				expect(modelInputs).toHaveLength(0);
				const completed = restored.sessionManager
					.getEntries()
					.find(
						entry =>
							entry.type === "custom_message" &&
							isRecord(entry.details) &&
							entry.details.requestId === "restart-ask-1" &&
							entry.details.state === "completed",
					);
				expect(completed?.type === "custom_message" ? completed.content : undefined).toContain(" completed;");
				expect(
					restored.sessionManager
						.getEntries()
						.filter(
							entry =>
								entry.type === "custom_message" &&
								isRecord(entry.details) &&
								entry.details.requestId === "restart-ask-1" &&
								entry.details.state === "completed",
						),
				).toHaveLength(1);
				expect(
					restored.sessionManager
						.getEntries()
						.filter(entry => entry.type === "custom" && entry.customType === "restart_request_transition")
						.at(-1),
				).toMatchObject({ data: { record: { state: "completed" } } });

				dialog.resolve({ data: { region: "west", version: "3.14" } });
				await pendingAskRestore;
				await restored.waitForIdle();
				await restored.settleInFlightMessagePersistence();
				const context = modelInputs.join("\n");
				expect(modelInputs).toHaveLength(1);
				expect(
					restored.sessionManager
						.getBranchView()
						.filter(
							entry =>
								entry.type === "message" &&
								entry.message.role === "toolResult" &&
								entry.message.toolCallId === askCallId,
						),
				).toHaveLength(1);
				expect(context).toContain(`Answer to ${askCallId} [region]: east`);
				expect(context).toContain(`Answer to ${askCallId} [version]: ${submittedAnswer}`);
				expect(context).not.toContain(`Answer to ${askCallId} [region]: west`);
				expect(context.indexOf("Restart restart-ask-1 completed")).toBeLessThan(
					context.indexOf(`Answer to ${askCallId} [version]`),
				);
				expect(context).not.toContain("Do not start another model turn until it completes");
				const answer = restored.sessionManager
					.buildSessionContext({ transcript: true })
					.messages.find(
						message =>
							message.role === "user" &&
							typeof message.content === "string" &&
							message.content.includes(`[version]: ${submittedAnswer}`),
					);
				expect(answer).toMatchObject({
					role: "user",
					content: `Answer to ${askCallId} [version]: ${submittedAnswer}`,
				});
				const savedImages = restored.sessionManager
					.buildSessionContext({ transcript: true })
					.messages.flatMap(message =>
						message.role === "user" && Array.isArray(message.content)
							? message.content.filter(part => part.type === "image")
							: [],
					);
				expect(savedImages).toEqual([image]);
			} finally {
				controller.dispose();
			}
		},
	);

	it("replays the restart window with exactly the current pending ask and restores goal work without waking an idle root", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const { session: restored, mock } = reopen(
			model,
			[{ role: "user", content: "choose", timestamp: Date.now() }],
			[],
			[{ content: ["continued after Escape"], stopReason: "stop" }],
		);
		const manager = restored.sessionManager;
		const appendAsk = (id: string) =>
			manager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "ask",
				content: [{ type: "text", text: "Pending question; reply in this session's chat" }],
				details: {
					pending: {
						id,
						html: `<form><label>Which target for ${id}?<select name="target"><option>Here</option><option>There</option></select></label></form>`,
					},
				},
				timestamp: Date.now(),
				isError: false,
			});
		// Five unanswered asks from earlier process lifetimes, as in the reported journal.
		for (const id of ["call_01a13cec", "call_01a13ec8", "call_01a13efa", "call_01a13f91", "toolu_01UTEsFZ"])
			appendAsk(id);
		appendRestartTransitions(manager, "previous-restart");
		manager.appendCustomEntry("restart_request_transition", {
			version: 1,
			identity: { instanceId: "previous", sessionId: manager.getSessionId(), generation: 0 },
			record: {
				version: 1,
				requestId: "previous-restart",
				sessionId: manager.getSessionId(),
				state: "completed",
				requestedAt: Date.now(),
				updatedAt: Date.now(),
				rootWasRunning: false,
			},
		});
		// Negative control: this ask was answered before the restart.
		appendAsk("toolu_01DGHLakyERoUepEGwJzo3En");
		manager.appendMessage({
			role: "user",
			content: "Answer to toolu_01DGHLakyERoUepEGwJzo3En [target]: Here",
			timestamp: Date.now(),
		});
		const currentAsk = "toolu_0127ueKLLVt1b5XwazFRUV6c";
		appendRestartTransitions(manager, "current-restart", () => appendAsk(currentAsk));
		// A later ask must not be claimed by this restart's recovery either.
		appendAsk("post-checkpoint-ask");
		const shown: string[] = [];
		const dialog = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
		const ui = {
			formDialog: (value: string) => {
				shown.push(value);
				return dialog.promise;
			},
		} as unknown as ExtensionUIContext;
		let restore: Promise<boolean> | undefined;
		let pending = false;
		let goalRestores = 0;
		const latest = manager
			.getBranchView()
			.findLast(entry => entry.type === "custom" && entry.customType === "restart_request_transition");
		if (latest?.type !== "custom" || !isRecord(latest.data) || !isRecord(latest.data.record))
			throw new Error("Missing restart record");
		manager.appendCustomEntry("restart_request_transition", {
			...latest.data,
			record: { ...latest.data.record, goalModeBefore: { goalId: "goal" } },
		});
		const controller = createRestartQueueController({
			session: restored,
			identity: () => ({ instanceId: "after", sessionId: manager.getSessionId(), generation: 2 }),
			restart: async () => {},
			restorePendingAsk: settled => {
				restore = restored.restorePendingAsk(ui, settled, () => {
					pending = true;
				});
				return pending;
			},
			restoreGoalMode: async () => {
				goalRestores++;
			},
		});
		try {
			await controller.restore();
			expect(shown).toHaveLength(1);
			expect(shown[0]).toContain(`Which target for ${currentAsk}?`);
			dialog.resolve(undefined);
			await restore;
			const presentations = manager
				.getBranchView()
				.filter(entry => entry.type === "custom" && entry.customType === "restart_asks_presented");
			expect(presentations.map(entry => (entry.type === "custom" ? entry.data : null))).toEqual([
				{ requestId: "current-restart", toolCallIds: [currentAsk] },
			]);
			expect(goalRestores).toBe(1);
			expect(mock.calls).toHaveLength(0);
			expect(
				manager
					.getBranchView()
					.filter(
						entry =>
							entry.type === "message" &&
							entry.message.role === "user" &&
							JSON.stringify(entry.message.content).includes(`Answer to ${currentAsk}`),
					),
			).toEqual([]);
			expect(await restored.restorePendingAsk(ui)).toBe(false);
			expect(shown).toHaveLength(1);
		} finally {
			dialog.resolve(undefined);
			controller.dispose();
		}
	}, 2_000);

	it("allows a failed restored ask dialog to be opened again", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const askCallId = "retryable-restored-ask";
		const html = '<form><label>Which target?<input name="target"></label></form>';
		const { session: restored } = reopen(model, [{ role: "user", content: "choose", timestamp: Date.now() }], [], []);
		restored.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: askCallId,
			toolName: "ask",
			content: [{ type: "text", text: "Pending question; reply in this session's chat" }],
			details: { pending: { id: askCallId, html } },
			timestamp: Date.now(),
			isError: false,
		});
		appendRestartTransitions(restored.sessionManager, "retryable-restart");
		let opens = 0;
		const ui = {
			formDialog: async () => {
				opens++;
				if (opens === 1) throw new Error("dialog could not open");
				return undefined;
			},
		} as unknown as ExtensionUIContext;
		const presented = () =>
			restored.sessionManager
				.getBranchView()
				.filter(entry => entry.type === "custom" && entry.customType === "restart_asks_presented");

		try {
			await expect(restored.restorePendingAsk(ui)).rejects.toThrow("dialog could not open");
			expect(presented()).toHaveLength(0);
			expect(await restored.restorePendingAsk(ui, answered => expect(answered).toBe(false))).toBe(true);
			expect(opens).toBe(2);
			expect(presented()).toHaveLength(1);
		} finally {
			await restored.dispose();
			session = undefined;
		}
	});

	it("does not re-present an answered ask or show a dialog when a restart has no pending ask", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		for (const answered of [true, false]) {
			const askCallId = "answered-async-ask";
			const html = '<form><input name="region"><input name="version"></form>';
			const messages: Message[] = answered
				? [
						{ role: "user", content: "choose deployment", timestamp: Date.now() },
						assistant(model, {
							stopReason: "toolUse",
							content: [{ type: "toolCall", id: askCallId, name: "ask", arguments: { html } }],
						}),
						{
							role: "toolResult",
							toolCallId: askCallId,
							toolName: "ask",
							content: [{ type: "text", text: "Pending question" }],
							details: { pending: { id: askCallId, sessionId: "old", html } },
							isError: false,
							timestamp: Date.now(),
						},
						assistant(model, { stopReason: "stop" }),
						{
							role: "user",
							content: `Answer to ${askCallId} [region]: east\nAnswer to ${askCallId} [version]: stable`,
							timestamp: Date.now(),
						},
					]
				: [
						{ role: "user", content: "ordinary finished session", timestamp: Date.now() },
						assistant(model, { content: [{ type: "text", text: "finished" }] }),
					];
			const { session: restored } = reopen(model, messages, [], []);
			appendRestartTransitions(restored.sessionManager, `restart-no-ask-${answered}`);
			const shown: string[] = [];
			const ui = {
				formDialog: async (requested: string) => {
					shown.push(requested);
					return undefined;
				},
			} as unknown as ExtensionUIContext;
			const sessionId = restored.sessionManager.getSessionId();
			const controller = createRestartQueueController({
				session: restored,
				identity: () => ({ instanceId: "new-instance", sessionId, generation: 2 }),
				restart: async () => {},
				restorePendingAsk: onAnswered => {
					let pending = false;
					void restored.restorePendingAsk(ui, onAnswered, () => {
						pending = true;
					});
					return pending;
				},
			});
			try {
				await controller.restore();
				expect(shown).toHaveLength(0);
				expect(
					restored.sessionManager
						.getEntries()
						.filter(
							entry =>
								entry.type === "custom_message" &&
								isRecord(entry.details) &&
								entry.details.requestId === `restart-no-ask-${answered}` &&
								entry.details.state === "completed" &&
								typeof entry.content === "string" &&
								entry.content.includes("completed"),
						),
				).toHaveLength(1);
			} finally {
				controller.dispose();
				await restored.dispose();
				session = undefined;
			}
		}
	});

	// An idle compaction persisted an eval snapshot after the finished turn, then omp got SIGHUP.
	const idleCompacted = [...answered, snapshot, exit];
	const declined: Record<string, Step[]> = {
		"a turn the user interrupted": [
			user("run the probe"),
			call("call_1", "probe", { value: "x" }),
			toolResult("call_1", "probe", "Execution interrupted", { isError: true }),
			userAbort(),
		],
		"a finished turn": answered,
		"a finished turn followed by an idle compaction's eval snapshot": idleCompacted,
		// An older release's resume read that snapshot as an unfinished tail and closed it; then another restart.
		"a finished turn whose idle snapshot an older release closed": [...idleCompacted, abort(), exit],
	};

	it.each(Object.entries(declined))("leaves %s as it is", async (_label, steps) => {
		const { session, mock } = open(transcript(...steps));
		await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
		expect(mock.calls.length).toBe(0);
	});

	// An extension's prompt hit a context overflow; recovery compacted, wrote an eval snapshot,
	// and a hard kill (no exit recorded) cut off the retried request.
	const overflowKilled = [...answered, extensionPrompt, snapshot];
	// An idle compaction's snapshot, then an extension's prompt a kill cut off before any answer.
	const promptAfterSnapshot = [...answered, snapshot, extensionPrompt, exit];
	const restorable: Record<string, Step[]> = {
		// A compaction mid-turn: the prompt was never answered, then the snapshot, then a shutdown cut it off.
		"shutdown abort after a mid-turn snapshot": [user("go on"), snapshot, exit, abort()],
		// A restored request a second shutdown cut off: the first abort stays on disk before the second.
		"second shutdown abort": [user("go on"), abort(), exit, abort()],
		"second shutdown abort after the reopen's snapshot": [user("go on"), abort(), snapshotEntry, exit, abort()],
		// A `/retry` after a clean quit and reopen, cut off by SIGHUP: a live abort (it has `completedAt`).
		"live /retry abort after reopen": [
			user("go on"),
			userAbort(),
			quit,
			snapshotEntry,
			exit,
			abort({ completedAt: 1 }),
		],
		"shutdown abort of an extension prompt": [...answered, extensionPrompt, exit, abort()],
		"hard-killed extension prompt after overflow compaction": overflowKilled,
		// Killed again after `--restore` closed that turn with its recovery abort.
		"the same, killed again after its recovery abort": [...overflowKilled, recover],
		// Esc, then `/retry` that overflowed; recovery's snapshot follows the old user abort.
		"hard-killed /retry after overflow": [user("go on"), userAbort({ completedAt: 1 }), snapshot],
		"hard-killed extension prompt after quit and reopen": [...answered, quit, extensionPrompt, snapshot],
		"extension prompt after an idle snapshot": promptAfterSnapshot,
		"the same, closed by exit recovery": [...promptAfterSnapshot, recover],
	};
	// Rendered and saved, never sent to the model: it cannot have started a turn.
	const displayOnly: Step = m => void m.appendCustomMessageEntry("bash-row", "ls", true, undefined, "user", 1, true);
	const notRestorable: Record<string, Step[]> = {
		"older release's abort after a snapshot entry": [...answered, snapshotEntry, exit, abort()],
		"idle snapshot followed only by a display-only custom message": [...answered, snapshot, displayOnly, exit],
	};

	it.each(Object.entries(restorable))("hasRestorableTurn: %s", (_label, steps) => {
		expect(hasRestorableTurn(transcript(...steps).getBranch())).toBe(true);
	});

	it.each(Object.entries(notRestorable))("hasRestorableTurn rejects: %s", (_label, steps) => {
		expect(hasRestorableTurn(transcript(...steps).getBranch())).toBe(false);
	});
});
