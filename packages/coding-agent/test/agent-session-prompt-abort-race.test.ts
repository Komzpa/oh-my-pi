/**
 * abort() can land while prompt() still normalizes images, before PromptOptions.onPromptAdmitted fires: the
 * prompt must be dropped (handed to setPromptDropped) instead of starting a turn or entering a queue afterward.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, AgentBusyError, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { withRequirementInput } from "@oh-my-pi/pi-coding-agent/session/requirement-input";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	RequirementsLedgerRuntime,
	type PreparedRequirementCandidate,
} from "@oh-my-pi/pi-coding-agent/session/requirements-ledger-runtime";
import { getLatestRequirements } from "@oh-my-pi/pi-coding-agent/tools/requirements-ledger";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools/todo";
import * as imageVisionFallback from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { createExtensionSession, createTestSession, disposeTestSessions, onDispose } from "./helpers/t-agent-session-7";

// Normalization is always held by a spy, so the payload is never decoded.
const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "AAAA" };
const interrupt = { reason: USER_INTERRUPT_LABEL };

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
});

/** `handled()` counts invoked responses; a call past the script fails without counting. */
function create(responses: MockHandler[]) {
	let handled = 0;
	const counted = responses.map((response): MockHandler => (context, options) => {
		handled++;
		return typeof response === "function" ? response(context, options) : response;
	});
	const harness = createTestSession({ responses: counted, settings: { "todo.enabled": false } });
	const dropped: string[] = [];
	harness.session.setPromptDropped(prompt => dropped.push(prompt.text));
	return { ...harness, dropped, handled: () => handled };
}

/** A gate: `wait()` (or the mock response `respond`) resolves `reached`, then blocks until `release()` or dispose. */
function hold() {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	onDispose(() => gate.resolve());
	const wait = () => {
		reached.resolve();
		return gate.promise;
	};
	const respond = async (): Promise<MockResponse> => {
		await wait();
		return { content: ["first turn"] };
	};
	return { reached: reached.promise, release: () => gate.resolve(), wait, respond };
}

/** Holds image normalization for image-bearing calls until released. */
function holdImageNormalization() {
	const gate = hold();
	vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
		if (images?.length) await gate.wait();
		return images;
	});
	return gate;
}

/** Nothing stayed queued to ride a post-abort drain, and only the first response ran. */
function expectNoStrandedInput(session: AgentSession, handled: number) {
	expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
	expect(handled).toBe(1);
}

describe("AgentSession prompt admission racing abort", () => {
	function createRequirementSession(responses: MockHandler[]) {
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": true });
		const createdSession: { current?: AgentSession } = {};
		const sessionManager = SessionManager.inMemory();
		const todo = new TodoTool({
			cwd: sessionManager.getCwd(),
			hasUI: false,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			settings,
			getTodoPhases: () => createdSession.current?.getTodoPhases() ?? [],
			setTodoPhases: phases => createdSession.current?.setTodoPhases(phases),
		});
		const harness = createTestSession({
			responses,
			sessionManager,
			settings,
			tools: [todo as unknown as AgentTool],
		});
		createdSession.current = harness.session;
		const dropped: string[] = [];
		harness.session.setPromptDropped(prompt => dropped.push(prompt.text));
		return { ...harness, dropped };
	}

	it.each([false, true])("drops a prompt (streaming: %p) when abort lands mid-normalization", async streaming => {
		const turn = hold();
		const { session, dropped, handled } = create([turn.respond, { content: ["should not run"] }]);
		const normalization = holdImageNormalization();
		const running = streaming ? session.prompt("start") : undefined;
		if (streaming) await turn.reached;

		let admitted = false;
		const racing = session.prompt("racing", {
			images: [IMAGE],
			streamingBehavior: "followUp",
			onPromptAdmitted: () => {
				admitted = true;
			},
		});
		await normalization.reached;
		const aborting = session.abort(interrupt);
		turn.release();
		await aborting;
		normalization.release();

		expect(await racing).toBe(true);
		await running;
		await session.waitForIdle();
		expect({ admitted, dropped }).toEqual({ admitted: false, dropped: ["racing"] });
		expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [], liveSteered: 0 });
		expect(handled()).toBe(streaming ? 1 : 0);
	});

	it("discards a prepared direct candidate when abort wins before admission", async () => {
		const { session, sessionManager } = createRequirementSession([{ content: ["should not run"] }]);
		const prepareEntered = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<PreparedRequirementCandidate | undefined>();
		vi.spyOn(RequirementsLedgerRuntime.prototype, "prepareCandidate").mockImplementation(() => {
			prepareEntered.resolve();
			return prepared.promise;
		});
		let admitted = false;
		const prompt = session.prompt("raw user ask", {
			onPromptAdmitted: () => {
				admitted = true;
			},
		});
		await withTimeout(prepareEntered.promise, 2_000, "Direct candidate preparation never started");
		const sessionId = sessionManager.getHeader()?.id;
		if (!sessionId) throw new Error("Expected an active session identity");
		let aborting: Promise<void> | undefined;
		queueMicrotask(() => {
			aborting = session.abort();
		});
		prepared.resolve({ sessionId, sourceText: "raw user ask", images: [] });
		await withTimeout(prompt, 2_000, "Direct prompt did not settle after abort");
		expect(admitted).toBe(false);
		expect(getLatestRequirements(sessionManager.getBranch())).toEqual([]);
		await aborting;
	});

	it("retries an Agent.prompt busy rejection and captures only after the retry is admitted", async () => {
		const { session, sessionManager } = createRequirementSession([{ content: ["accepted after retry"] }]);
		const originalPrompt = Agent.prototype.prompt as (this: Agent, ...args: any[]) => Promise<void>;
		let calls = 0;
		vi.spyOn(Agent.prototype, "prompt").mockImplementation(function (this: Agent, ...args: any[]) {
			calls++;
			if (calls === 1) return Promise.reject(new AgentBusyError());
			return originalPrompt.apply(this, args);
		});
		let admitted = false;

		await session.prompt("retryable raw ask", {
			onPromptAdmitted: () => {
				admitted = true;
			},
		});
		await session.waitForIdle();

		expect(calls).toBe(2);
		expect(admitted).toBe(true);
		expect(getLatestRequirements(sessionManager.getBranch())).toMatchObject([
			{ id: "R1", classification: "candidate", rawText: "retryable raw ask" },
		]);
		expect(getLatestRequirements(sessionManager.getBranch())).toHaveLength(1);
	});

	it("does not persist a candidate when Agent.prompt rejects before claiming a run", async () => {
		const { session, sessionManager } = createRequirementSession([{ content: ["must not run"] }]);
		vi.spyOn(Agent.prototype, "prompt").mockImplementation(() =>
			Promise.reject(new Error("injected Agent.prompt preflight rejection")),
		);
		let admitted = false;

		await expect(
			session.prompt("rejected raw ask", {
				onPromptAdmitted: () => {
					admitted = true;
				},
			}),
		).rejects.toThrow("injected Agent.prompt preflight rejection");

		expect(admitted).toBe(false);
		expect(sessionManager.getBranch().filter(entry => entry.type === "custom")).toEqual([]);
		expect(getLatestRequirements(sessionManager.getBranch())).toEqual([]);
	});

	it("rechecks prompt generation after the final queued session check", async () => {
		const turn = hold();
		const { session, sessionManager } = createRequirementSession([turn.respond]);
		const running = session.prompt("agent turn", { attribution: "agent" });
		await withTimeout(turn.reached, 2_000, "First turn never started");

		const prepareEntered = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<PreparedRequirementCandidate | undefined>();
		vi.spyOn(RequirementsLedgerRuntime.prototype, "prepareCandidate").mockImplementation(() => {
			prepareEntered.resolve();
			return prepared.promise;
		});
		let admitted = false;
		const queued = session.prompt("queued user ask", {
			streamingBehavior: "steer",
			onPromptAdmitted: () => {
				admitted = true;
			},
		});
		await withTimeout(prepareEntered.promise, 2_000, "Queued candidate preparation never started");
		const sessionId = sessionManager.getHeader()?.id;
		if (!sessionId) throw new Error("Expected an active session identity");
		prepared.resolve({ sessionId, sourceText: "queued user ask", images: [] });
		let aborting: Promise<void> | undefined;
		// Promise resolution schedules the queue continuation first. It passes the
		// initial generation check and awaits the already-current session check;
		// this abort then lands before that await's continuation.
		queueMicrotask(() => {
			aborting = session.abort();
		});
		await withTimeout(queued, 2_000, "Queued admission did not settle");
		expect(admitted).toBe(false);
		expect(getLatestRequirements(sessionManager.getBranch())).toEqual([]);
		expect(session.getQueuedMessages()).toEqual({ steering: [], followUp: [], liveSteered: 0 });

		turn.release();
		await running.catch(() => {});
		await aborting;
		await session.waitForIdle();
	});

	it("captures a queued user ask once with its raw text before dispatch", async () => {
		const turn = hold();
		const { session, sessionManager } = createRequirementSession([turn.respond, { content: ["queued turn"] }]);
		const running = session.prompt("agent turn", { attribution: "agent" });
		await withTimeout(turn.reached, 2_000, "First turn never started");
		const originalPrepare = RequirementsLedgerRuntime.prototype.prepareCandidate;
		let captures = 0;
		vi.spyOn(RequirementsLedgerRuntime.prototype, "prepareCandidate").mockImplementation(function (
			this: RequirementsLedgerRuntime,
			...args
		) {
			captures++;
			return originalPrepare.apply(this, args);
		});
		let admitted = false;
		const queued = withRequirementInput("/review raw request", () =>
			session.prompt("expanded prompt", {
				streamingBehavior: "steer",
				onPromptAdmitted: () => {
					admitted = true;
				},
			}),
		);
		await expect(queued).resolves.toBe(true);
		expect(admitted).toBe(true);
		expect(getLatestRequirements(sessionManager.getBranch())).toMatchObject([
			{ id: "R1", classification: "candidate", rawText: "/review raw request" },
		]);
		turn.release();
		await running;
		await session.waitForIdle();
		expect(captures).toBe(1);
		expect(getLatestRequirements(sessionManager.getBranch())).toHaveLength(1);
		expect(
			session.agent.state.messages
				.filter(message => message.role === "assistant")
				.flatMap(message => (Array.isArray(message.content) ? message.content : []))
				.filter(part => part.type === "text")
				.map(part => part.text)
				.join("\n"),
		).not.toContain("Not audit-verified: R1");
	});

	it("does not capture queued agent-attributed asks", async () => {
		const turn = hold();
		const { session, sessionManager } = createRequirementSession([turn.respond, { content: ["queued turn"] }]);
		const running = session.prompt("agent turn", { attribution: "agent" });
		await withTimeout(turn.reached, 2_000, "First turn never started");
		const prepareSpy = vi.spyOn(RequirementsLedgerRuntime.prototype, "prepareCandidate");
		let admitted = false;
		const queued = session.prompt("parent notice", {
			attribution: "agent",
			streamingBehavior: "steer",
			onPromptAdmitted: () => {
				admitted = true;
			},
		});
		await queued;
		expect(admitted).toBe(true);
		expect(prepareSpy).not.toHaveBeenCalled();
		expect(getLatestRequirements(sessionManager.getBranch())).toEqual([]);
		turn.release();
		await running;
		await session.waitForIdle();
		expect(getLatestRequirements(sessionManager.getBranch())).toEqual([]);
	});

	it("captures an aside user ask once even when the idle drain later delivers it", async () => {
		const turn = hold();
		const { session, sessionManager } = createRequirementSession([turn.respond, { content: ["aside turn"] }]);
		const running = session.prompt("agent turn", { attribution: "agent" });
		await withTimeout(turn.reached, 2_000, "First turn never started");
		const originalPrepare = RequirementsLedgerRuntime.prototype.prepareCandidate;
		let captures = 0;
		vi.spyOn(RequirementsLedgerRuntime.prototype, "prepareCandidate").mockImplementation(function (
			this: RequirementsLedgerRuntime,
			...args
		) {
			captures++;
			return originalPrepare.apply(this, args);
		});
		let admitted = false;
		const aside = session.prompt("aside raw question", {
			streamingBehavior: "aside",
			onPromptAdmitted: () => {
				admitted = true;
			},
		});
		await aside;
		expect(admitted).toBe(true);
		expect(getLatestRequirements(sessionManager.getBranch())).toMatchObject([
			{ id: "R1", classification: "candidate", rawText: "aside raw question" },
		]);
		turn.release();
		await running;
		await session.waitForIdle();
		expect(captures).toBe(1);
		expect(getLatestRequirements(sessionManager.getBranch())).toHaveLength(1);
	});

	it("keeps the next prompt busy when an interrupted setup unwinds late", async () => {
		const { session, modelRegistry } = create([{ content: ["done"] }]);
		const setups = [hold(), hold()];
		const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (...args) => {
			await setups.shift()?.wait();
			return getApiKey(...args);
		});
		const [first, second] = setups;

		const firstPrompt = session.prompt("first");
		await first.reached;
		await session.abort();
		const secondPrompt = session.prompt("second");
		await second.reached;
		expect(session.isStreaming).toBe(true);

		first.release();
		await firstPrompt;
		expect(session.isStreaming).toBe(true);
		second.release();
		await secondPrompt;
		expect(session.isStreaming).toBe(false);
	});

	it("settles a turn begun while abort() was finishing, running a steer queued as it ends", async () => {
		const turn = hold();
		const { session } = create([turn.respond, { content: ["steered"] }]);
		// Hold abort() at its last await, after the turn it interrupts is idle but before it resets the bracket.
		const abortEnd = hold();
		const onTaskAborted = session.goalRuntime.onTaskAborted.bind(session.goalRuntime);
		session.goalRuntime.onTaskAborted = async (...args) => {
			await onTaskAborted(...args);
			await abortEnd.wait();
		};
		// A steer that lands as the turn ends, after the agent loop's last look at its queue.
		const steered = Promise.withResolvers<void>();
		let agentEnds = 0;
		session.subscribe(event => {
			if (event.type !== "agent_end") return;
			if (++agentEnds > 1) return steered.resolve();
			session.agent.steer({ role: "user", content: "tail steer", attribution: "user", timestamp: Date.now() });
		});

		const aborting = session.abort();
		await abortEnd.reached;
		const running = session.prompt("go");
		await turn.reached;
		abortEnd.release();
		await aborting;
		turn.release();
		await running;

		await steered.promise;
		expect({ agentEnds, queued: session.agent.hasQueuedMessages() }).toEqual({ agentEnds: 2, queued: false });
	});

	it("builds image descriptions using the model selected by the live refresh", async () => {
		const { session } = create([{ content: ["done"] }]);
		const original = session.model!;
		session.refreshModelSelection = async () => {
			session.agent.setModel({ ...original, input: ["text"] });
			return true;
		};
		const spy = vi.spyOn(imageVisionFallback, "describeAttachedImagesForTextModel").mockResolvedValue([]);
		await session.prompt("describe this", { images: [IMAGE] });
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("joinActiveTurn refuses steers racing abort, including an image steer whose normalization outlives it", async () => {
		const turn = hold();
		const { session, handled } = create([turn.respond]);
		const running = session.prompt("start");
		await turn.reached;
		expect(await session.joinActiveTurn("steer the live run")).toBe(true);
		const normalization = holdImageNormalization();
		const imageSteer = session.joinActiveTurn("steer with an image", [IMAGE]);
		await normalization.reached;

		// `#abortInProgress` is set synchronously at abort() entry: a steer admitted behind it would ride the
		// post-abort drain, and the post-preprocessing recheck must use it too (`isStreaming` still reads true).
		const aborting = session.abort(interrupt);
		expect(await session.joinActiveTurn("steer during abort")).toBe(false);
		normalization.release();
		expect(await imageSteer).toBe(false);
		turn.release();
		await aborting;
		await running;
		await session.waitForIdle();
		// The user interrupt withdraws the earlier queued steer; the refused ones never reached a queue.
		expectNoStrandedInput(session, handled());
	});

	it("joinActiveTurn parks during a prompt's pre-dispatch window and injects into that turn", async () => {
		const normalization = holdImageNormalization();
		const turn = hold();
		const { session, handled } = create([turn.respond]);

		// The client claim is reserved while the prompt dispatches: the steer parks until its run goes live.
		const dispatching = session.prompt("start", { images: [IMAGE] });
		await normalization.reached;
		const steer = session.joinActiveTurn("steer during dispatch");
		// Proving the steer has not settled needs a bounded real wait.
		expect(await Promise.race([steer.then(() => "settled"), Bun.sleep(50).then(() => "parked")])).toBe("parked");

		normalization.release();
		await turn.reached;
		turn.release();
		expect(await steer).toBe(true);
		await dispatching;
		await session.waitForIdle();
		expect(handled()).toBe(1);
		// The steer lands in the run's history after its first response.
		const indexOf = (role: string, text: string) =>
			session.agent.state.messages.findIndex(m => m.role === role && JSON.stringify(m).includes(text));
		expect(indexOf("user", "steer during dispatch")).toBeGreaterThan(indexOf("assistant", "first turn"));
	});

	it("refuses a steer whose owning turn settled while the steer's preprocessing ran", async () => {
		const normalization = holdImageNormalization();
		const [turnA, wake] = [hold(), hold()];
		const { session, handled } = create([turnA.respond, wake.respond]);
		const runningA = session.prompt("start");
		await turnA.reached;
		const steer = session.joinActiveTurn("steer with an image", [IMAGE]);
		await normalization.reached;

		// Turn A settles mid-preprocessing and an agent-initiated turn takes the agent: streaming, not client-owned.
		turnA.release();
		await runningA;
		const waking = session.sendCustomMessage("wake up", { deliverAs: "nextTurn", triggerTurn: true });
		await wake.reached;

		// Client ownership is rechecked after preprocessing: no injecting into a run with no client forwarder.
		normalization.release();
		expect(await steer).toBe(false);
		expect(session.getQueuedMessages().steering).toEqual([]);
		wake.release();
		await waking;
		await session.waitForIdle();
		expect(handled()).toBe(2);
	});

	// deferAgentInitiatedTurns marks the session ACP-owned: no continuation may run without a client-owned prompt.
	// The park-until-live contract is client-independent: without a bridge the steer is refused the same way.
	it.each([
		["under an ACP client", { capabilities: {}, deferAgentInitiatedTurns: true }],
		["without a client", undefined],
	] as const)("refuses a steer whose owning prompt fails in setup, %s", async (_name, bridge) => {
		const { session, modelRegistry, handled } = create([{ content: ["one"] }, { content: ["two"] }]);
		if (bridge) session.setClientBridge(bridge satisfies ClientBridge);
		// The second key lookup holds turn two's setup, then fails it: an in-flight prompt no agent loop owns yet.
		const keyGate = hold();
		let keyCalls = 0;
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async () => {
			if (++keyCalls === 1) return "test-key";
			await keyGate.wait();
			return undefined;
		});

		await session.prompt("turn one");
		const failing = session.prompt("turn two");
		void failing.catch(() => undefined);
		await keyGate.reached;

		// The setup failure wakes the parked steer with the run never live: refused, the caller keeps its content.
		const admitted = session.joinActiveTurn("steer the failing turn");
		keyGate.release();
		await expect(failing).rejects.toThrow("No API key found");
		expect(await admitted).toBe(false);
		await session.waitForIdle();
		expectNoStrandedInput(session, handled());
	});

	it("joinActiveTurn hands idle slash commands back instead of failing, and still refuses them mid-run", async () => {
		const turn = hold();
		const { session, mock } = await createExtensionSession(
			pi => pi.registerCommand("queued-cmd", { handler: async () => {} }),
			{ responses: [turn.respond], settings: { "todo.enabled": false } },
		);

		// Idle: handed back unconsumed (`promptRequired`) so the host resubmits it through session/prompt.
		expect(await session.joinActiveTurn("/queued-cmd now")).toBe(false);

		const running = session.prompt("start");
		await turn.reached;
		await expect(session.joinActiveTurn("/queued-cmd now")).rejects.toThrow("cannot be queued");
		turn.release();
		await running;
		await session.waitForIdle();
		expect(mock.calls.length).toBe(1);
	});
});
