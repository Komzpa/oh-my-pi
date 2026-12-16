import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import * as artifacts from "@oh-my-pi/pi-coding-agent/session/artifacts";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { YieldTool, type YieldDetails } from "@oh-my-pi/pi-coding-agent/tools/yield";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	type AgentSession,
	type AgentSessionEvent,
	PromptDroppedError,
	type PromptOptions,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as availability from "@oh-my-pi/pi-coding-agent/session/provider-exhaustion";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { drive } from "../helpers/fake-clock";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	sessionEvents,
	testAgent,
	yieldEnd,
} from "../helpers/Ucodingagen10";
import { mockCreateAgentSession } from "../helpers/ucodingagen9";

/**
 * Contracts under test — a subagent that answers with nothing but incremental
 * `yield` sections must still be bounded:
 *
 * 1. Incremental yields are budget-bound. Every turn that carries a `yield`
 *    tool call latches the pending-commit flag, so a run whose turns are all
 *    yield turns must not slip past the soft budget stop and its hard-abort
 *    grace window.
 * 2. A forced final yield terminates the run. Once the reminder ladder pins
 *    the model to `yield` (`toolChoice`), an incremental section is the report
 *    it is going to produce: accept it instead of re-prompting forever, since
 *    an incremental yield satisfies the pin without ending the run.
 */

/** Emit budget: a guard must stop the run well before this many yield turns. */
const YIELD_TURN_CAP = 200;

interface MockSessionHandle {
	session: AgentSession;
	prompts: Array<{ text: string; options?: PromptOptions }>;
	abortCalls: () => number;
	/** An owner job that keeps the run open and can wake it, as the quiescence barrier sees it; the test flips it. */
	asyncPending: { value: boolean };
}

interface PromptTurn {
	promptIndex: number;
	emit: (event: AgentSessionEvent) => void;
	pushMessage: (message: unknown) => void;
}
type OnPrompt = (turn: PromptTurn) => "dropped" | void | Promise<"dropped" | void>;

function createMockSession(onPrompt: OnPrompt): MockSessionHandle {
	const { emit, subscribe } = sessionEvents();
	const messages: unknown[] = [];
	const prompts: Array<{ text: string; options?: PromptOptions }> = [];
	let abortCount = 0;
	let promptIndex = 0;
	const asyncPending = { value: false };

	const session = {
		...childSessionDefaults(),
		state: { messages: [] } as never,
		model: { api: "anthropic-messages" } as never,
		subscribe,
		prompt: async (text: string, options?: PromptOptions) => {
			promptIndex += 1;
			prompts.push({ text, options });
			const outcome = await onPrompt({ promptIndex, emit, pushMessage: message => messages.push(message) });
			// Mirrors AgentSession.prompt(): a dropped prompt resolves `true` unless the caller opted into rejection.
			if (outcome === "dropped" && options?.throwOnDrop) throw new PromptDroppedError();
			return true;
		},
		getLastAssistantMessage: () => messages[messages.length - 1] as never,
		sendUserMessage: async () => {},
		get isRunActive() {
			return asyncPending.value;
		},
		hasQueuedSteering: () => false,
		get wakeSources() {
			return asyncPending.value ? { jobs: ["bg_1"], agents: [], queued: false } : undefined;
		},
		getAsyncJobSnapshot: () => ({
			running: asyncPending.value
				? [{ id: "bg_1", label: "pytest", type: "bash" as const, status: "running" as const, startTime: 0 }]
				: [],
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [] },
		}),
		waitForRunEnd: async () => {
			asyncPending.value = false;
		},
		abort: async () => {
			abortCount += 1;
		},
	};

	return {
		session: session as unknown as AgentSession,
		prompts,
		abortCalls: () => abortCount,
		asyncPending,
	};
}

describe("runSubprocess incremental yield loops", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		tempDir = TempDir.createSync("pi-yield-loop-");
		// Drop recovery backs off on timers; `drive` advances the fake clock.
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		AsyncJobManager.resetForTests();
		tempDir[Symbol.dispose]();
	});

	function baseOptions(id: string, softRequestBudget: number) {
		return executorOptions(id, {
			agent: testAgent("scout"),
			outputSchema: {},
			task: "inventory the api surface",
			settings: Settings.isolated({ "task.softRequestBudget": softRequestBudget }),
			artifactsDir: tempDir.path(),
		});
	}

	/**
	 * A mock session for a spawn of `id`, whose session creation registers `id` as running (a revive passes the parked
	 * ref it reuses).
	 */
	function runningSession(id: string, onPrompt: OnPrompt) {
		const handle = createMockSession(onPrompt);
		mockCreateAgentSession(options => {
			if (options.expectedAgentRef === null) {
				AgentRegistry.global().register({
					id,
					displayName: id,
					kind: "sub",
					session: handle.session,
					sessionFile: null,
					status: "running",
				});
			} else if (options.expectedAgentRef) {
				AgentRegistry.global().attachSession(
					options.agentId ?? id,
					handle.session,
					options.sessionManager?.getSessionFile(),
					options.expectedAgentRef,
				);
			}
			return handle.session;
		});
		return handle;
	}

	function emitMessage(turn: PromptTurn, message: unknown) {
		turn.pushMessage(message);
		turn.emit({ type: "message_end", message } as AgentSessionEvent);
	}

	function say(turn: PromptTurn, text = "Working") {
		emitMessage(turn, assistantStop(text));
	}

	function emitYield(turn: PromptTurn, label: string, section?: number) {
		const id = `yield-${label}`;
		const type = section === undefined ? undefined : ["progress"];
		const data = type ? { section: `cleanup-${section}` } : { report: label };
		const args = type ? { type, result: { data } } : { data };
		emitMessage(turn, {
			role: "assistant",
			content: [{ type: "toolCall", id, name: "yield", arguments: args }],
			stopReason: "toolUse",
		});
		if (type) turn.emit({ type: "tool_execution_start", toolCallId: id, toolName: "yield", args: { type } });
		turn.emit(yieldEnd(data, id, type));
	}

	async function emitYieldCall(
		tool: YieldTool,
		callId: string,
		args: unknown,
		emit: (event: AgentSessionEvent) => void,
	): Promise<boolean> {
		try {
			const result = await tool.execute(callId, args);
			emit({ type: "tool_execution_end", toolCallId: callId, toolName: "yield", result, isError: false });
			return true;
		} catch (error) {
			emit({
				type: "tool_execution_end",
				toolCallId: callId,
				toolName: "yield",
				result: { content: [{ type: "text", text: String(error) }], details: {} },
				isError: true,
			});
			return false;
		}
	}

	function createYieldTool(): YieldTool {
		return new YieldTool({ cwd: "/tmp", hasUI: false, settings: Settings.isolated() } as ToolSession);
	}

	it("reports a cold unavailable provider as infrastructure before catalog resolution or child dispatch", async () => {
		const create = vi.spyOn(sdkModule, "createAgentSession");
		vi.spyOn(availability, "providerExhaustionExclusion").mockReturnValue({
			provider: "codex-lb",
			reason: "provider unavailable (discovery)",
			until: Date.now() + 300_000,
		});
		vi.spyOn(availability, "providerExhaustionRecord").mockReturnValue(undefined);
		const result = await drive(
			runSubprocess({
				...baseOptions("cold-provider", 10),
				modelOverride: "codex-lb/gpt-6.1-sol",
			}),
		);
		expect(result.exitCode).toBe(1);
		expect(result.failureKind).toBe("infrastructure");
		expect(JSON.parse(result.error!)).toMatchObject({
			code: "provider_chain_unavailable",
			providers: [{ provider: "codex-lb", reason: "provider unavailable (discovery)" }],
		});
		expect(create).not.toHaveBeenCalled();
	});

	for (const publicationFails of [false, true]) {
		it(`terminates failed startup before artifact publication (fails=${publicationFails}) and releases its waiting sender`, async () => {
			const registry = AgentRegistry.global();
			const bus = new IrcBus(registry);
			const id = "failed-startup-publication";
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let reassigned = false;
			const write = artifacts.writeArtifact;
			vi.spyOn(artifacts, "writeArtifact").mockImplementation(async (file, text) => {
				if (file.endsWith(`${id}.md`) && !reassigned) {
					reached.resolve();
					await release.promise;
					if (publicationFails) throw new Error("artifact publication failed");
				}
				return write(file, text);
			});
			vi.spyOn(availability, "providerExhaustionExclusion").mockReturnValue({
				provider: "codex-lb",
				reason: "provider unavailable (discovery)",
				until: Date.now() + 300_000,
			});
			vi.spyOn(availability, "providerExhaustionRecord").mockReturnValue(undefined);
			const create = vi.spyOn(sdkModule, "createAgentSession");
			let receipt: Promise<IrcDeliveryReceipt> | undefined;
			const stop = registry.onChange(() => {
				if (!receipt && registry.get(id)?.starting) receipt = bus.send({ from: "Main", to: id, body: "continue" });
			});
			const run = runSubprocess({ ...baseOptions(id, 10), modelOverride: "codex-lb/gpt-6.1-sol" });
			try {
				await drive(reached.promise);
				expect(create).not.toHaveBeenCalled();
				expect(registry.get(id)?.status).toBe("aborted");
				expect(registry.isRunning(registry.get(id)!)).toBe(false);
				expect(receipt).toBeDefined();
				expect(await drive(receipt!)).toMatchObject({
					outcome: "failed",
					error: expect.stringContaining("stopped during startup"),
				});
				const old = registry.get(id)!;
				registry.unregister(id, old);
				stop();
				reassigned = true;
				const delivered = vi.fn(async () => "injected" as const);
				const handle = createMockSession(turn => emitYield(turn, "reassigned"));
				handle.session.deliverIrcMessage = delivered;
				create.mockImplementation(async (options = {}) => {
					Object.assign(handle.session, { sessionManager: options.sessionManager });
					registry.attachSession(id, handle.session, undefined, options.expectedAgentRef ?? undefined);
					return {
						session: handle.session,
						extensionsResult: {} as LoadExtensionsResult,
						setToolUIContext: () => {},
						eventBus: new EventBus(),
					};
				});
				const next = await drive(
					runSubprocess({
						...baseOptions(id, 10),
						modelRegistry: {
							refresh: async () => {},
							getAvailable: () => [],
							getAll: () => [],
						} as unknown as ModelRegistry,
					}),
				);
				expect({ code: next.exitCode, error: next.error }).toEqual({ code: 0, error: undefined });
				const replacement = registry.get(id)!;
				expect(replacement).not.toBe(old);
				expect(await bus.send({ from: "Main", to: id, body: "new assignment" })).toMatchObject({
					outcome: "injected",
				});
				expect(delivered).toHaveBeenCalledTimes(1);
				release.resolve();
				const result = await drive(run);
				expect(result.exitCode).toBe(1);
				expect(result.failureKind).toBe("infrastructure");
				expect(result.aborted).not.toBe(true);
				expect(JSON.parse(result.error!).code).toBe("provider_chain_unavailable");
				expect(registry.get(id)).toBe(replacement);
				expect(replacement.status).toBe("idle");
			} finally {
				stop();
				release.resolve();
				await drive(run);
			}
		});
	}

	for (const [status, errorType, expectedClass] of [
		[402, "billing_error", "entitlement"],
		[500, "server_error", undefined],
	] as const) {
		it(`classifies terminal ${status} as ${expectedClass ? "infrastructure" : "ordinary"} failure`, async () => {
			const handle = createMockSession(({ pushMessage }) => {
				pushMessage({
					role: "assistant",
					content: [],
					stopReason: "error",
					provider: "muse",
					model: "test",
					errorStatus: status,
					errorType,
					errorMessage: "opaque provider response",
				});
			});
			mockCreateAgentSession(handle.session);
			const result = await drive(runSubprocess(baseOptions(`terminal-${status}`, 10)));
			expect(result.exitCode).toBe(1);
			expect(result.failureKind).toBe(expectedClass ? "infrastructure" : undefined);
			if (expectedClass) expect(result.error).toBe(`provider unavailable (${expectedClass})`);
			else expect(result.error).toContain("opaque provider response");
		});
	}

	it("accepted terminal A keeps the first result after 18 refused yields", async () => {
		const id = "AcceptedThenRefused";
		const tool = createYieldTool();
		const accepted: boolean[] = [];
		const handle = runningSession(id, async ({ promptIndex, emit }) => {
			if (promptIndex !== 1) return;
			accepted.push(await emitYieldCall(tool, "first", { data: { report: "FIRST" } }, emit));
			for (let index = 0; index < 18; index++) {
				accepted.push(await emitYieldCall(tool, `later-${index}`, { data: { report: "LATER" } }, emit));
			}
		});
		handle.asyncPending.value = true;

		const result = await runSubprocess(baseOptions(id, 0));

		expect(result.exitCode).toBe(0);
		expect(result.aborted).toBe(false);
		expect(result.error).toBeUndefined();
		expect(JSON.parse(result.output)).toEqual({ report: "FIRST" });
		expect(result.extractedToolData?.yield).toHaveLength(1);
		expect(accepted).toEqual([true, ...Array(18).fill(false)]);
		expect(handle.prompts).toHaveLength(1);
		expect(handle.abortCalls()).toBe(1);
	});

	it("accepted terminal B refuses incremental and terminal follow-ups without appending", async () => {
		const id = "AcceptedThenIncremental";
		const tool = createYieldTool();
		const accepted: boolean[] = [];
		const handle = runningSession(id, async ({ promptIndex, emit }) => {
			if (promptIndex !== 1) return;
			accepted.push(await emitYieldCall(tool, "first", { data: { report: "FIRST" } }, emit));
			// A late async delivery must not reopen the accepted terminal state.
			emit({
				type: "message_start",
				message: {
					role: "custom",
					customType: "async-result",
					content: "late result",
					display: true,
					timestamp: Date.now(),
				},
			} as AgentSessionEvent);
			accepted.push(await emitYieldCall(tool, "section", { type: ["closure"], data: "APPENDED" }, emit));
			accepted.push(await emitYieldCall(tool, "last", { data: { report: "REPLACEMENT" } }, emit));
		});
		handle.asyncPending.value = true;

		const result = await runSubprocess(baseOptions(id, 0));

		expect(result.exitCode).toBe(0);
		expect(result.aborted).toBe(false);
		expect(JSON.parse(result.output)).toEqual({ report: "FIRST" });
		expect(result.extractedToolData?.yield).toHaveLength(1);
		expect(accepted).toEqual([true, false, false]);
		expect(handle.prompts).toHaveLength(1);
		expect(handle.abortCalls()).toBe(1);
	});

	it("fails a worker whose only yield is invalid", async () => {
		const id = "InvalidOnly";
		const tool = createYieldTool();
		runningSession(id, async ({ promptIndex, emit }) => {
			if (promptIndex === 1) expect(await emitYieldCall(tool, "invalid", {}, emit)).toBe(false);
		});

		const result = await runSubprocess(baseOptions(id, 0));

		expect(result.exitCode).toBe(1);
		expect(result.extractedToolData?.yield).toBeUndefined();
	});

	it.each([true, false])("stops retrying a dropped assignment after four attempts (delivered=%s)", async delivered => {
		const id = "RetryAssignment";
		const handle = runningSession(id, turn => {
			if (!delivered || turn.promptIndex < 4) return "dropped";
			emitYield(turn, "RECOVERED");
		});
		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts.map(({ text }) => text)).toEqual(Array(4).fill("inventory the api surface"));
		expect(result.exitCode).toBe(delivered ? 0 : 1);
		if (delivered) expect(result.output).toContain("RECOVERED");
		else expect(result.error).toContain("initial prompt dropped before provider dispatch after 4 attempts");
	});

	it.each([true, false])("retries the same dropped yield reminder (delivered=%s)", async delivered => {
		const id = "RetryReminder";
		const handle = runningSession(id, turn => {
			if (turn.promptIndex === 1) say(turn);
			else if (!delivered || turn.promptIndex === 2) return "dropped";
			else emitYield(turn, "REMINDER");
		});
		const result = await drive(runSubprocess(baseOptions(id, 0)));
		const reminders = handle.prompts.slice(1).map(({ text }) => text);
		expect(reminders).toEqual(Array(delivered ? 2 : 4).fill(reminders[0]));
		expect(result.exitCode).toBe(delivered ? 0 : 1);
		if (delivered) expect(result.output).toContain("REMINDER");
		else expect(result.error).toContain("yield reminder dropped before provider dispatch after 4 attempts");
	});

	it("keeps a section from another turn incremental while a dropped final reminder retries", async () => {
		const id = "ForcedDropScout";
		let droppedFinal: PromptTurn | undefined;
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex <= 3) {
				say(turn, `still working (${promptIndex})`);
				return;
			}
			if (promptIndex === 4) {
				droppedFinal = turn;
				return "dropped";
			}
			emitYield(turn, "FINAL");
		});
		handle.session.waitForIdle = async () => {
			if (!droppedFinal) return;
			// A concurrent wake turn submits a section while the dropped final
			// reminder waits to retry; the forced-final pin was never delivered.
			emitYield(droppedFinal, "late-section", 1);
			droppedFinal = undefined;
		};

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts).toHaveLength(5);
		expect(handle.prompts[4]?.text).toBe(handle.prompts[3]?.text);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("FINAL");
	});

	it("keeps a run of incremental-yield-only turns inside the soft budget", async () => {
		const id = "YieldLoopScout";
		// Budget 2 → stop at 3 requests, hard abort at 3 + BUDGET_STOP_GRACE_REQUESTS.
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex !== 1) return;
			for (let i = 1; i <= YIELD_TURN_CAP; i++) {
				// A real agent loop keeps taking turns until the monitor aborts
				// the session; the second abort is the budget hard-abort (the
				// first is the soft stop, which does not end the run).
				if (handle.abortCalls() >= 2) break;
				emitYield(turn, `section-${i}`, i);
			}
		});

		const result = await drive(runSubprocess(baseOptions(id, 2)));

		expect(result.requests).toBeLessThan(YIELD_TURN_CAP);
		expect(result.aborted).toBe(true);
		expect(result.abortReason).toMatch(/budget/i);
	});

	it("ends the run when the forced final yield comes back incremental", async () => {
		const id = "PinnedScout";
		// Budget disabled: only the forced-yield ladder can bound this run.
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex <= 3) {
				// Text-only turns walk the reminder ladder to its final retry,
				// which pins `toolChoice` to `yield`.
				say(turn, `still working (${promptIndex})`);
				return;
			}
			for (let i = 1; i <= YIELD_TURN_CAP; i++) {
				if (handle.abortCalls() >= 1) break;
				emitYield(turn, `section-${i}`, i);
			}
		});

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		// The final reminder pins the model to `yield`.
		expect(handle.prompts).toHaveLength(4);
		expect(handle.prompts[3]?.options?.toolChoice).toEqual({ type: "tool", name: "yield" });
		// The pinned yield ends the run with the section it submitted.
		expect(result.requests).toBeLessThan(YIELD_TURN_CAP);
		expect(result.aborted).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output)).toMatchObject({ progress: { section: "cleanup-1" } });
	});

	it("latches a real forced-final incremental yield before accepting another call", async () => {
		const id = "RealPinnedScout";
		let first: YieldDetails | undefined;
		const tool = new YieldTool({
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated(),
		} as ToolSession);
		const handle = runningSession(id, async turn => {
			if (turn.promptIndex <= 3) {
				say(turn, "working");
				return;
			}
			first = (await tool.execute("forced-section", { type: ["progress"], data: { section: "final" } })).details;
		});
		handle.session.getToolByName = name => (name === "yield" ? tool : undefined);
		const result = await runSubprocess(baseOptions(id, 0));
		expect(result.exitCode).toBe(0);
		expect(handle.prompts).toHaveLength(4);
		expect(first).toMatchObject({ status: "success", complete: true });
		await expect(tool.execute("replacement", { data: "changed" })).rejects.toThrow("already submitted");
		tool.resetTurnState();
		expect((await tool.execute("next-run", { data: "new result" })).details?.status).toBe("success");
	});

	it("completes the forced terminal yield even with owner work pending", async () => {
		const id = "PendingScout";
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex <= 3) {
				say(turn, `still working (${promptIndex})`);
				return;
			}
			if (promptIndex === 4) {
				// Acceptance ends the run; pending owner work is reaped at teardown.
				handle.asyncPending.value = true;
				emitYield(turn, "FIRST");
				return;
			}
		});

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts).toHaveLength(4);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("FIRST");
	});

	it("never dispatches an async-pending notice after terminal acceptance", async () => {
		const id = "NoPostAcceptanceNotice";
		const handle = runningSession(id, turn => {
			const { promptIndex } = turn;
			if (promptIndex > 1) return "dropped";
			emitYield(turn, "FIRST");
		});
		handle.asyncPending.value = true;

		const result = await drive(runSubprocess(baseOptions(id, 0)));

		expect(handle.prompts).toHaveLength(1);
		expect(result.exitCode).toBe(0);
		expect(result.error).toBeUndefined();
		expect(result.output).toContain("FIRST");
	});
});
