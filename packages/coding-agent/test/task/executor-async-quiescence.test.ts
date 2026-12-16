/** Owner work settles before yield reminders, never after terminal acceptance. */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as autoBackgroundModule from "@oh-my-pi/pi-coding-agent/async/auto-background";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	attachIrcWakeTurnMonitor,
	type ExecutorOptions,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { formatTaskResultSummary } from "@oh-my-pi/pi-coding-agent/task/result-summary";
import { previewLine } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { TempDir, sanitizeText } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
	yieldEnd,
} from "../helpers/Ucodingagen10";

const baseAgent = executorOptions("base").agent;

interface AsyncQuiescenceHarness {
	session: AgentSession;
	prompts: string[];
	abortCalls: () => number;
	runEndWaits: () => number;
	emitTerminalYield: (data: unknown) => void;
	emitAssistant: (text: string, totalTokens?: number) => void;
	finishJob: () => void;
	/** The model cancels the job: it settles without a delivery and the run ends. */
	cancelJob: () => void;
	/** Owners `handOffBashJobs` handed the running jobs to, in call order. */
	handOffs: string[];
}

interface AsyncSessionOptions {
	/** Observable work may remain after the session's wake barrier closes. */
	observeOnly?: boolean;
	abort?: () => Promise<void>;
	dispose?: () => Promise<void>;
	asyncJobManager?: AsyncJobManager;
	/** The run is held open by this live child agent instead of a background job. */
	childAgent?: string;
	/**
	 * The delivered result names its job: passive (observe-only) when true, holding the run when false. A passive
	 * job never holds the run, so pair `true` with `childAgent`: the result lands while the child agent finishes.
	 */
	passive?: boolean;
	/** A job still running when the run is held open: passive (`holdsRun: false`) or holding the run. */
	runningJob?: { holdsRun: boolean };
}

/**
 * Mock session with the run-lifecycle surface the barrier drives:
 * `isRunActive` / `wakeSources` / `getAsyncJobSnapshot` / `waitForRunEnd`.
 * The run stays open while the job runs; the job "finishes" during the first
 * wait for the run end, which injects the async-result follow-up (custom
 * message_start) and a plain assistant reaction WITHOUT a fresh yield —
 * exactly the review's stale-yield scenario.
 */
function createAsyncSession(
	onPrompt: (params: { text: string; promptIndex: number; harness: AsyncQuiescenceHarness }) => void,
	options: AsyncSessionOptions = {},
): AsyncQuiescenceHarness {
	const { emit, subscribe } = sessionEvents();
	const state = { messages: [] as AssistantMessage[] };
	const prompts: string[] = [];
	let abortCount = 0;
	let runEndWaitCount = 0;
	let pendingAsync = options.observeOnly !== true;
	let runningJobs: Array<{ id: string; label?: string; holdsRun?: boolean }> = options.runningJob
		? [{ id: "job-1", label: "background build", holdsRun: options.runningJob.holdsRun }]
		: options.childAgent
			? []
			: [{ id: "job-1", label: "background build" }];
	let toolCallSeq = 0;

	const emitTerminalYield = (data: unknown) => emit(yieldEnd(data, `yield-${++toolCallSeq}`));

	const finishJob = () => {
		pendingAsync = false;
		runningJobs = [];
		// Owner job completed: the session injects the async-result follow-up
		// turn. The model reacts with text only — no fresh yield.
		emit({
			type: "message_start",
			message: {
				role: "custom",
				customType: "async-result",
				content: "<system-notice>Background job job-1 has completed.\nexit 1: build FAILED</system-notice>",
				display: true,
				attribution: "agent",
				...(options.passive === undefined
					? {}
					: { details: { jobs: [{ jobId: "job-1", ...(options.passive ? { holdsRun: false } : {}) }] } }),
				timestamp: Date.now(),
			},
		} as AgentSessionEvent);
		const reaction = assistantStop("The background build failed after I yielded.");
		state.messages.push(reaction);
		emit({ type: "message_end", message: reaction } as AgentSessionEvent);
	};
	const emitAssistant = (text: string, totalTokens = 0) => {
		const message = assistantStop(text, totalTokens);
		state.messages.push(message);
		emit({ type: "message_end", message } as AgentSessionEvent);
	};
	const cancelJob = () => {
		pendingAsync = false;
		runningJobs = [];
	};
	const handOffs: string[] = [];

	const harness: AsyncQuiescenceHarness = {
		session: undefined as unknown as AgentSession,
		prompts,
		abortCalls: () => abortCount,
		runEndWaits: () => runEndWaitCount,
		emitTerminalYield,
		emitAssistant,
		finishJob,
		cancelJob,
		handOffs,
	};

	const baseAgent = executorOptions("base").agent;

	const session = {
		...childSessionDefaults(),
		state,
		asyncJobManager: options.asyncJobManager,
		subscribe,
		prompt: async (text: string) => {
			prompts.push(text);
			onPrompt({ text, promptIndex: prompts.length, harness });
			return true;
		},
		getLastAssistantMessage: () => state.messages[state.messages.length - 1],
		get isRunActive() {
			return pendingAsync;
		},
		hasQueuedSteering: () => false,
		get wakeSources() {
			if (!pendingAsync) return undefined;
			const agents = options.childAgent ? [options.childAgent] : [];
			return {
				jobs: runningJobs.filter(job => job.holdsRun !== false).map(job => job.id),
				agents,
				queued: false,
			};
		},
		getAsyncJobSnapshot: () => ({ running: runningJobs, recent: [] }),
		handOffBashJobs: (ownerId: string) => {
			handOffs.push(ownerId);
			const jobs = runningJobs.map(job => ({ id: job.id, label: job.label ?? "" }));
			cancelJob();
			return jobs;
		},
		waitForRunEnd: async () => {
			runEndWaitCount += 1;
			if (!pendingAsync) return;
			// A child agent that finishes without messaging back ends the run as is.
			if (options.childAgent) {
				if (options.passive) harness.finishJob();
				pendingAsync = false;
			} else harness.finishJob();
		},
		abort: async () => {
			abortCount += 1;
			await options.abort?.();
		},
		dispose: options.dispose ?? (async () => {}),
	};
	harness.session = session as unknown as AgentSession;
	return harness;
}

function runChild(harness: AsyncQuiescenceHarness, id: string, overrides?: Partial<ExecutorOptions>) {
	mockCreateAgentSession(harness.session);
	return runSubprocess(executorOptions(id, { outputSchema: {}, ...overrides }));
}

describe("runSubprocess async work and terminal acceptance", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		AsyncJobManager.resetForTests();
	});

	it("cancels and reaps pending owner jobs when a follow-up accepts terminal yield", async () => {
		const id = "follow-up-owner-cleanup";
		const manager = new AsyncJobManager({});
		const ownerStopped = Promise.withResolvers<void>();
		const otherStopped = Promise.withResolvers<void>();
		const ownerJobId = manager.register(
			"eval",
			"pending follow-up work",
			async ({ signal }) => {
				signal.addEventListener("abort", () => ownerStopped.resolve(), { once: true });
				await ownerStopped.promise;
				return "owner stopped";
			},
			{ ownerId: id },
		);
		const otherJobId = manager.register(
			"eval",
			"another owner's work",
			async ({ signal }) => {
				signal.addEventListener("abort", () => otherStopped.resolve(), { once: true });
				await otherStopped.promise;
				return "other owner stopped";
			},
			{ ownerId: "another-owner" },
		);
		const harness = createAsyncSession(
			({ harness: h }) => {
				expect(manager.getJob(ownerJobId)?.status).toBe("running");
				h.emitTerminalYield({ report: "FIRST" });
			},
			{ asyncJobManager: manager },
		);
		harness.session.setWorkPoolYieldItems = async () => {};
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(harness.session);

		try {
			const result = await runSubagentFollowUpTurn({ id, agent: baseAgent, message: "continue" });

			expect(result.exitCode).toBe(0);
			expect(JSON.parse(result.output)).toEqual({ report: "FIRST" });
			expect(manager.getJob(ownerJobId)?.abortController.signal.aborted).toBe(true);
			expect(manager.getJob(ownerJobId)?.status).toBe("cancelled");
			expect(manager.getJob(ownerJobId)?.endTime).toBeNumber();
			expect(manager.getJob(otherJobId)?.status).toBe("running");
			expect(manager.getJob(otherJobId)?.abortController.signal.aborted).toBe(false);
		} finally {
			await manager.dispose({ timeoutMs: 1000 });
		}
	});

	it("releases held wakes after the shared follow-up deadline while owner cleanup remains pending", async () => {
		const id = "follow-up-deferred-owner-cleanup";
		const manager = new AsyncJobManager({});
		const gate = Promise.withResolvers<void>();
		const jobId = manager.register(
			"eval",
			"abort-insensitive owner work",
			async () => {
				await gate.promise;
				return "late cleanup finished";
			},
			{ ownerId: id },
		);
		let cleanupFinished = false;
		const completion = manager.getJob(jobId)!.promise.then(() => {
			cleanupFinished = true;
		});
		const harness = createAsyncSession(({ harness: h }) => h.emitTerminalYield({ report: "FIRST" }), {
			asyncJobManager: manager,
		});
		harness.session.setWorkPoolYieldItems = async () => {};
		const release = vi.fn();
		harness.session.holdIrcWakes = () => release;
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(harness.session);
		try {
			const result = await runSubagentFollowUpTurn({ id, agent: baseAgent, message: "continue" });
			expect(result.exitCode).toBe(0);
			expect(JSON.parse(result.output)).toEqual({ report: "FIRST" });
			expect(manager.getJob(jobId)?.abortController.signal.aborted).toBe(true);
			expect(cleanupFinished).toBe(false);
			expect(release).toHaveBeenCalledTimes(1);
		} finally {
			gate.resolve();
			await completion;
			await manager.dispose();
		}
	}, 10_000);

	it("keeps terminal acceptance final when a late async result is delivered", async () => {
		const harness = createAsyncSession(({ harness: h }) => {
			h.emitTerminalYield({ report: "FIRST" });
			h.finishJob();
			h.emitTerminalYield({ report: "LATER" });
		});

		const result = await runChild(harness, "quiescence-first-yield");

		expect(harness.prompts).toHaveLength(1);
		expect(harness.runEndWaits()).toBe(0);
		expect(harness.abortCalls()).toBe(1);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output)).toEqual({ report: "FIRST" });
		expect(result.extractedToolData?.yield).toHaveLength(1);
	});

	it("waits for a pending owner job before spending a yield reminder", async () => {
		const harness = createAsyncSession(({ harness: h }) => {
			if (h.runEndWaits() === 0) {
				h.emitAssistant("Waiting for job-1.");
				return;
			}
			h.emitTerminalYield({ report: "Build failed; job-1 delivered its result." });
		});

		const result = await runChild(harness, "quiescence-wait-before-yield");

		expect(harness.runEndWaits()).toBe(1);
		expect(harness.prompts).toHaveLength(2);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("Build failed; job-1 delivered its result.");
	});

	it("does not demand a refreshed yield after terminal acceptance", async () => {
		const harness = createAsyncSession(({ harness: h }) => {
			h.emitTerminalYield({ report: "FIRST" });
		});

		const result = await runChild(harness, "quiescence-no-refresh");

		expect(harness.prompts).toHaveLength(1);
		expect(harness.runEndWaits()).toBe(0);
		expect(result.exitCode).toBe(0);
		expect(result.error).toBeUndefined();
		expect(JSON.parse(result.output)).toEqual({ report: "FIRST" });
	});

	it("hands a still-running job to the parent and returns the yield without waiting", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitTerminalYield({ report: "REPORT: build started" });
		});

		const result = await runChild(harness, "pending-jobs-handoff", { parentAgentId: "Main" });

		expect(harness.handOffs).toEqual(["Main"]);
		expect(harness.runEndWaits()).toBe(0);
		expect(harness.prompts).toHaveLength(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("REPORT: build started");
		expect(result.handedOffJobs).toEqual([{ id: "job-1", label: "background build" }]);
		expect(formatTaskResultSummary(result, { totalDurationMs: 0 })).toMatch(
			/<handed-off-jobs>[\s\S]*job-1[\s\S]*<\/handed-off-jobs>/,
		);
	});

	it("transfers the only observe-only job even after the session run ended", async () => {
		const harness = createAsyncSession(({ harness: h }) => h.emitTerminalYield({ report: "started" }), {
			observeOnly: true,
		});
		const result = await runChild(harness, "passive-handoff", { parentAgentId: "Main" });
		expect(result.exitCode).toBe(0);
		expect(result.handedOffJobs?.map(job => job.id)).toEqual(["job-1"]);
		expect(harness.runEndWaits()).toBe(0);
	});

	it("denies a block-mode yield with a nonholding job until the worker cancels it", async () => {
		const harness = createAsyncSession(
			({ harness: h, promptIndex }) => {
				if (promptIndex === 1) h.emitTerminalYield({ report: "started" });
				else h.cancelJob();
			},
			{ observeOnly: true },
		);
		const result = await runChild(harness, "passive-block", {
			parentAgentId: "Main",
			settings: Settings.isolated({ "task.pendingJobs": "block" }),
		});
		expect(harness.prompts).toHaveLength(2);
		expect(harness.prompts[1]).toContain("job-1");
		expect(result.exitCode).toBe(0);
		expect(result.handedOffJobs).toBeUndefined();
	});

	it("hands jobs off when a message-result run ends its turn", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitAssistant("Report: tests are running in job-1.");
		});

		const result = await runChild(harness, "pending-jobs-handoff-message", {
			parentAgentId: "Main",
			outputSchema: undefined,
		});

		expect(harness.handOffs).toEqual(["Main"]);
		expect(harness.runEndWaits()).toBe(0);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("Report: tests are running in job-1.");
		expect(result.handedOffJobs?.map(job => job.id)).toEqual(["job-1"]);
	});

	it("keeps waiting on the job when an isolated run cannot hand it off", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitTerminalYield({ report: "STALE" });
			else h.emitTerminalYield({ report: "FRESH" });
		});

		const result = await runChild(harness, "pending-jobs-isolated", {
			parentAgentId: "Main",
			worktree: "/tmp/pending-jobs-isolated",
		});

		expect(harness.handOffs).toEqual([]);
		expect(result.handedOffJobs).toBeUndefined();
		expect(result.exitCode).toBe(0);
	});

	it("reminds a blocked run on every turn end until its jobs settle", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) h.emitTerminalYield({ report: "REPORT: done" });
			// Second prompt (first reminder): the model stands by and ends its turn.
			if (promptIndex === 3) h.cancelJob();
		});

		const result = await runChild(harness, "pending-jobs-block", {
			parentAgentId: "Main",
			settings: Settings.isolated({ "task.pendingJobs": "block" }),
		});

		expect(harness.prompts).toHaveLength(3);
		expect(harness.prompts[1]).toContain("job-1");
		expect(harness.prompts[2]).toContain("job-1");
		expect(harness.handOffs).toEqual([]);
		expect(harness.runEndWaits()).toBe(0);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("REPORT: done");
		expect(result.handedOffJobs).toBeUndefined();
	});

	it("terminates immediately on yield when nothing can wake the run", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) {
				h.finishJob();
				h.emitTerminalYield({ report: "done" });
			}
		});

		const result = await runChild(harness, "quiescence-no-async");

		expect(harness.prompts).toHaveLength(1);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("done");
	});

	it("does not wait on a second idle barrier after a terminal yield", async () => {
		const harness = createAsyncSession(({ promptIndex, harness: h }) => {
			if (promptIndex === 1) {
				h.finishJob();
				h.emitTerminalYield({ report: "done" });
			}
		});
		const idleStarted = Promise.withResolvers<void>();
		const releaseIdle = Promise.withResolvers<void>();
		let idleCalls = 0;
		harness.session.waitForIdle = async () => {
			idleCalls += 1;
			idleStarted.resolve();
			await releaseIdle.promise;
		};

		const run = runChild(harness, "quiescence-no-second-idle");
		const outcome = await Promise.race([
			run.then(() => "completed" as const),
			idleStarted.promise.then(() => "blocked" as const),
		]);
		releaseIdle.resolve();
		const result = await run;

		expect(outcome).toBe("completed");
		expect(idleCalls).toBe(0);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("done");
	});

	it("preserves a successful yield across deferred cleanup and waits for every late resource", async () => {
		const abortStarted = Promise.withResolvers<void>();
		const abortGate = Promise.withResolvers<void>();
		const disposeGate = Promise.withResolvers<void>();
		const lateJobGate = Promise.withResolvers<void>();
		const manager = new AsyncJobManager({});
		const cleanupGraceMs = 0;
		let lateJobId: string | undefined;
		let deferredCleanup: Promise<void> | undefined;
		const harness = createAsyncSession(
			({ promptIndex, harness: h }) => {
				if (promptIndex !== 1) return;
				h.finishJob();
				h.emitAssistant("captured before cleanup", 7);
				h.emitTerminalYield({ report: "yielded output" });
			},
			{
				abort: async () => {
					abortStarted.resolve();
					await abortGate.promise;
				},
				dispose: async () => {
					lateJobId = manager.register(
						"task",
						"shutdown-time job",
						async () => {
							await lateJobGate.promise;
							return "late result";
						},
						{ ownerId: "cleanup-timeout" },
					);
					await disposeGate.promise;
				},
			},
		);

		const run = runChild(harness, "cleanup-timeout", {
			asyncJobManager: manager,
			keepAlive: false,
			cleanupGraceMs,
			onCleanupDeferred: completion => {
				deferredCleanup = completion;
			},
		});
		await abortStarted.promise;
		// abortStarted synchronizes with the in-flight cleanup; a zero grace
		// exercises the deadline/deferred-ownership transition without sleeping.

		const result = await run;
		// The run yielded successfully; a teardown that drains past the cleanup
		// deadline is handed off asynchronously and MUST NOT overwrite the
		// successful outcome with an aborted status (issue #9670).
		expect(result.exitCode).toBe(0);
		expect(result.aborted).toBe(false);
		expect(result.abortReason).toBeUndefined();
		expect(result.output).toContain("yielded output");
		expect(result.usage?.totalTokens).toBe(7);
		expect(lateJobId).toBeDefined();
		expect(deferredCleanup).toBeDefined();

		let cleanupSettled = false;
		const cleanupOutcome = deferredCleanup?.then(
			() => {
				cleanupSettled = true;
			},
			() => {
				cleanupSettled = true;
			},
		);
		abortGate.resolve();
		disposeGate.reject(new Error("dispose failed"));
		for (let attempt = 0; attempt < 10 && manager.getJob(lateJobId ?? "")?.status === "running"; attempt += 1) {
			await Promise.resolve();
		}
		expect(cleanupSettled).toBe(false);
		expect(manager.getJob(lateJobId ?? "")?.status).toBe("cancelled");

		lateJobGate.resolve();
		await cleanupOutcome;
		expect(cleanupSettled).toBe(true);
	}, 15_000);
});

describe("real executor terminal yield with worker-owned bash", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		AsyncJobManager.resetForTests();
	});

	// Event-based file wait: the fixture child signals through files, so the
	// test awaits the real filesystem event instead of polling on a timer.
	async function waitForFile(pathname: string): Promise<void> {
		if (await Bun.file(pathname).exists()) return;
		const dir = path.dirname(pathname);
		const base = path.basename(pathname);
		const { promise, resolve } = Promise.withResolvers<void>();
		const watcher = fs.watch(dir, (_event, filename) => {
			if (filename === base) {
				watcher.close();
				resolve();
			}
		});
		void Bun.file(pathname)
			.exists()
			.then(exists => {
				if (exists) {
					watcher.close();
					resolve();
				}
			});
		await promise;
	}

	async function runOwnedJob(options: { autoBackground?: boolean; finish?: "before-yield" | "after-refusal" } = {}) {
		using root = TempDir.createSync("@omp-yield-live-job-");
		const id = "yield-live-job";
		const dir = root.path();
		const accepted = path.join(dir, "accepted");
		const release = path.join(dir, "release");
		const cutover = path.join(dir, "cutover");
		const fixture = path.join(dir, "fixture.ts");
		// Updater-shaped fixture: writes an accepted marker, pauses before
		// cutover, then writes the cutover marker. The pause is file-gated
		// (after-refusal), immediate (before-yield), or never-ending
		// (abandonment). A module file with static imports lets the gated
		// child watch the filesystem directly; the test awaits filesystem
		// events and job promises, never a guessed duration.
		if (options.finish === "before-yield") {
			await Bun.write(
				fixture,
				`await Bun.write(${JSON.stringify(accepted)}, "accepted"); await Bun.write(${JSON.stringify(cutover)}, "installed");`,
			);
		} else if (options.finish === "after-refusal") {
			await Bun.write(
				fixture,
				`import { watch } from "node:fs"; await Bun.write(${JSON.stringify(accepted)}, "accepted"); const gated = Promise.withResolvers(); const watcher = watch(${JSON.stringify(dir)}, (_event, filename) => { if (filename === "release") { watcher.close(); gated.resolve(); } }); if (await Bun.file(${JSON.stringify(release)}).exists()) { watcher.close(); } else { await gated.promise; } await Bun.write(${JSON.stringify(cutover)}, "installed");`,
			);
		} else {
			await Bun.write(
				fixture,
				`await Bun.write(${JSON.stringify(accepted)}, "accepted"); await Promise.withResolvers().promise;`,
			);
		}
		const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)}`;
		const manager = new AsyncJobManager({});
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(auth);
		const sessionRef: { current?: AgentSession } = {};
		let jobStarted = false;
		let jobId = "";
		let jobCommand = "";
		let jobStartedAt = 0;
		let refused = 0;
		const mock = createMockModel({
			handler: async () => {
				const session = sessionRef.current;
				if (!session) throw new Error("session not ready");
				if (!jobStarted) {
					jobStarted = true;
					return {
						content: [
							{
								type: "toolCall",
								id: "start-job",
								name: "bash",
								arguments: { command, timeout: 30 },
							},
						],
					};
				}
				const firstResult = session.messages.find(
					(message): message is ToolResultMessage =>
						message.role === "toolResult" && message.toolCallId === "first-yield",
				);
				if (!firstResult) {
					await waitForFile(accepted);
					expect(await Bun.file(accepted).text()).toBe("accepted");
					const job =
						manager.getRunningJobs({ ownerId: id }, { includeForeground: true })[0] ??
						manager.getAllJobs({ ownerId: id })[0];
					if (!job) throw new Error("worker-owned bash job missing");
					expect(job.type).toBe("bash");
					jobId = job.id;
					jobCommand = previewLine(sanitizeText(job.process?.command ?? job.label), 120);
					jobStartedAt = job.startTime;
					expect(job.ownerId).toBe(id);
					if (options.finish !== "before-yield") {
						expect(
							manager.getRunningJobs({ ownerId: id }, { includeForeground: true }).map(job => job.id),
						).toContain(jobId);
					}
					// Watched delivery is suppressed, like the incident's
					// bg_113 row: the guard must still see the running job.
					if (options.finish === undefined) manager.watchJobs([jobId]);
					if (options.finish === "before-yield") await job.promise;
					return {
						content: [
							{
								type: "toolCall" as const,
								id: "first-yield",
								name: "yield",
								arguments: { data: { report: "done" } },
							},
						],
					};
				}
				if (
					session.messages.find(
						message => message.role === "toolResult" && message.toolCallId === "finished-yield",
					) ??
					session.messages.find(message => message.role === "toolResult" && message.toolCallId === "second-yield")
				) {
					throw new Error("unexpected extra model turn after terminal acceptance");
				}
				if (session.messages.find(message => message.role === "toolResult" && message.toolCallId === "wait-job")) {
					expect(manager.getJob(jobId)?.status).toBe("completed");
					return {
						content: [
							{
								type: "toolCall" as const,
								id: "finished-yield",
								name: "yield",
								arguments: { data: { report: "done" } },
							},
						],
					};
				}
				if (firstResult.isError !== true) throw new Error("first yield was accepted without refusal");
				refused += 1;
				expect(JSON.stringify(firstResult)).toContain(jobId);
				expect(JSON.stringify(firstResult)).toContain("elapsed");
				expect(JSON.stringify(firstResult)).toContain(process.execPath);
				expect(manager.getJob(jobId)?.status).toBe("running");
				expect(manager.getJob(jobId)?.abortController.signal.aborted).toBe(false);
				if (options.finish === "after-refusal") {
					await Bun.write(release, "go");
					return { content: [{ type: "toolCall", id: "wait-job", name: "wait", arguments: {} }] };
				}
				return {
					content: [
						{
							type: "toolCall" as const,
							id: "second-yield",
							name: "yield",
							arguments: { data: { report: "done" } },
						},
					],
				};
			},
		});
		const created = await sdkModule.createAgentSession({
			cwd: root.path(),
			agentDir: root.path(),
			modelRegistry,
			model: mock,
			sessionManager: SessionManager.inMemory(root.path()),
			asyncJobManager: manager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"launch.enabled": false,
			}),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			requireYieldTool: true,
			toolNames: ["bash", "wait", "yield"],
			parentTaskPrefix: id,
			agentId: id,
			taskDepth: 1,
		});
		sessionRef.current = created.session;
		const session = created.session;
		session.agent.streamFn = mock.stream;
		const promote = vi.spyOn(autoBackgroundModule, "resolveAutoBackgroundWaitMs").mockReturnValue(0);
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(session);
		try {
			const result = await runSubagentFollowUpTurn({ id, agent: baseAgent, message: "run the updater fixture" });
			const installed = await Bun.file(cutover).exists();
			const job = manager.getJob(jobId);
			return {
				result,
				refused,
				installed,
				jobId,
				command: jobCommand,
				jobStatus: job?.status,
				startedAt: jobStartedAt,
			};
		} finally {
			promote.mockRestore();
			await manager.dispose({ timeoutMs: 1000 });
			await session.dispose();
			auth.close();
		}
	}

	for (const autoBackground of [false, true]) {
		it(`refuses once before accepting abandonment through the real executor (auto-background=${autoBackground})`, async () => {
			const { result, refused, installed, jobId, command, jobStatus, startedAt } = await runOwnedJob({
				autoBackground,
			});
			expect(result.exitCode).toBe(0);
			expect(refused).toBe(1);
			expect(result.abandonedJobs).toEqual([
				{
					id: jobId,
					type: "bash",
					command,
					startedAt,
					elapsedMs: expect.any(Number),
				},
			]);
			expect(result.extractedToolData?.yield).toHaveLength(1);
			expect(result.stderr).toContain(jobId);
			expect(jobStatus).toBe("cancelled");
			expect(installed).toBe(false);
		}, 20_000);
	}

	it("preserves the updater through refusal and accepts its receipt after wait", async () => {
		const { result, refused, installed } = await runOwnedJob({ finish: "after-refusal" });
		expect(result.exitCode).toBe(0);
		expect(refused).toBe(1);
		expect(installed).toBe(true);
		expect(result.abandonedJobs).toBeUndefined();
		expect(result.stderr).toBe("");
	}, 20_000);

	it("accepts the first terminal yield when the job has already finished", async () => {
		const { result, refused, installed } = await runOwnedJob({ finish: "before-yield" });
		expect(result.exitCode).toBe(0);
		expect(refused).toBe(0);
		expect(installed).toBe(true);
		expect(result.abandonedJobs).toBeUndefined();
	}, 20_000);
});

it("does not start a second autonomous turn after a refused yield succeeds in the same loop", async () => {
	using root = TempDir.createSync("@omp-wake-retry-");
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(auth);
	let requests = 0;
	const mock = createMockModel({
		handler: () => ({
			content: [
				{
					type: "toolCall",
					name: "yield",
					arguments: ++requests === 1 ? { type: "result", data: "" } : { data: "retained" },
				},
			],
		}),
	});
	const { session } = await sdkModule.createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry,
		model: mock,
		sessionManager: SessionManager.inMemory(root.path()),
		settings: Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		}),
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		requireYieldTool: true,
		toolNames: ["yield"],
		agentId: "wake-retry",
		taskDepth: 1,
	});
	session.agent.streamFn = mock.stream;
	let turns = 0;
	let refusals = 0;
	let accepted = 0;
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_start") turns++;
		if (event.type === "tool_execution_end" && event.toolName === "yield") {
			if (event.isError) refusals++;
			else accepted++;
		}
	});
	attachIrcWakeTurnMonitor(session, { id: "wake-retry", agent: baseAgent });
	try {
		await session.prompt("return the answer");
		await session.waitForIdle();
		expect(refusals).toBe(1);
		expect(accepted).toBe(1);
		expect(turns).toBe(1);
		expect(requests).toBe(2);
		expect(session.queuedMessageCount).toBe(0);
	} finally {
		unsubscribe();
		await session.dispose();
		auth.close();
	}
}, 20_000);
