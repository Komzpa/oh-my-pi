import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type AsideBoundary, type AsideMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BashTool, TodoTool, WriteTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgTodoMidRunNudges } from "@oh-my-pi/pi-coding-agent/tools/settings";
import {
	createTestSession,
	createTodoSession,
	disposeTestSessions,
	emitTextStop,
	emitToolRoundTrip,
	harnessDir,
} from "./helpers/t-agent-session-7";

/**
 * Regression coverage for issue #3651: the mid-run todo nudge is a MODEL-ONLY hint (hidden custom
 * message, no `todo_reminder` event), separate from the user-visible stop-time ladder. Only
 * successful mutating tool results tick it; a `todo` state write re-arms it; `todo.midRunNudges`
 * shapes the budget (`off`, `capped` after two unanswered nudges, `backoff` doubling 12→192).
 *
 * Drives the aside provider directly: the agent loop polls it between tool-use turns, so polling it
 * after synthesized `message_end` events mirrors that injection point without a real model.
 */
type AsideProvider = (boundary: AsideBoundary) => AsideMessage[] | Promise<AsideMessage[]>;
const kAside = Symbol("test.asideProvider");
type TaggedAgent = Agent & { [kAside]?: AsideProvider };

const THRESHOLD = 12; // MID_RUN_NUDGE_MUTATION_THRESHOLD
const CEILING = THRESHOLD * 2 ** 4; // after MID_RUN_NUDGE_BACKOFF_DOUBLINGS
const NUDGE_TYPE = "mid-run-todo-nudge";

describe("AgentSession mid-run todo reconciliation nudge", () => {
	let session: AgentSession;
	let settings: Settings;
	let reminders: number[];
	let asideProvider: AsideProvider | undefined;
	let tempDir: ReturnType<typeof harnessDir>;
	let taskExecutions: number;
	let bashExecutions: number;

	beforeEach(() => {
		// Capture the aside provider AgentSession installs, tagged on this session's agent only.
		const original = Agent.prototype.setAsideMessageProvider;
		vi.spyOn(Agent.prototype, "setAsideMessageProvider").mockImplementation(function (this: TaggedAgent, fn) {
			if (fn) this[kAside] ??= fn;
			original.call(this, fn);
		});
		({ session, settings, reminders } = createTodoSession(["Sweep call sites", "Update tests", "Polish docs"]));
		tempDir = harnessDir();
		session.commitTodoPhases([
			{
				name: "Refactor pass",
				tasks: ["Sweep call sites", "Update tests", "Polish docs"].map((content, index) => ({
					content,
					status: index === 0 ? ("in_progress" as const) : ("pending" as const),
					schedule: {
						dependencies: [],
						estimate: {
							optimisticSeconds: 60,
							likelySeconds: 120,
							pessimisticSeconds: 300,
							confidence: "medium" as const,
							basis: "Synthetic bounded task",
							updatedAt: Date.now(),
						},
					},
				})),
			},
		]);
		asideProvider = (session.agent as TaggedAgent)[kAside];
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeTestSessions();
	});

	function emit(toolName: string, count: number, result?: { isError?: boolean; details?: unknown }): void {
		for (let i = 0; i < count; i++) emitToolRoundTrip(session, toolName, result);
	}

	/** A compaction boundary: the earlier nudge left the model's context, but no todo state was written. */
	function compact(): void {
		const kept = session.sessionManager.appendMessage({
			role: "user",
			content: "Continue work",
			timestamp: Date.now(),
		});
		session.sessionManager.appendCompaction("Earlier work", undefined, kept, 100);
	}

	/** Polls the aside provider in the same task as the emits: the counter must update synchronously (PR #3652). */
	function drainNudges(): CustomMessage[] {
		if (!asideProvider) throw new Error("aside provider was never captured");
		const result = asideProvider("work");
		if (result instanceof Promise) throw new Error("aside provider unexpectedly returned a Promise");
		const out: CustomMessage[] = [];
		for (const entry of result) {
			const message = typeof entry === "function" ? entry() : entry;
			if (!message || message.role !== "custom") continue;
			if ((message as CustomMessage).customType !== NUDGE_TYPE) continue;
			session.agent.emitExternalEvent({ type: "message_end", message });
			out.push(message as CustomMessage);
		}
		return out;
	}

	function setupAdmissionTools(): AgentSession {
		const admissionSettings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": true,
			"todo.reminders": true,
			"todo.remindersMax": 3,
		});
		const admissionSession: { current?: AgentSession } = {};
		const toolSession: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => admissionSession.current?.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			settings: admissionSettings,
			getTodoPhases: () => admissionSession.current?.getTodoPhases() ?? [],
			setTodoPhases: phases => admissionSession.current?.setTodoPhases(phases),
		};
		const todoTool = new TodoTool(toolSession);
		const writeTool = new WriteTool(toolSession);
		taskExecutions = 0;
		const taskTool: AgentTool = {
			name: "task",
			label: "Task",
			description: "Mock planning worker dispatch",
			parameters: type({}),
			approval: "exec",
			execute: async () => {
				taskExecutions++;
				return { content: [{ type: "text", text: "task-ok" }] };
			},
		};
		const realBash = new BashTool(toolSession);
		const bashTool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Mock bash with production approval",
			parameters: type({}),
			approval: realBash.approval,
			execute: async () => {
				bashExecutions++;
				return { content: [{ type: "text", text: "bash-ok" }] };
			},
		};
		bashExecutions = 0;
		const tools = [todoTool, writeTool, taskTool, bashTool] as unknown as AgentTool[];
		const harness = createTestSession({
			settings: admissionSettings,
			tools,
			config: {
				toolRegistry: new Map<string, AgentTool>([
					["todo", todoTool as unknown as AgentTool],
					["write", writeTool as unknown as AgentTool],
					["task", taskTool],
					["bash", bashTool],
				]),
			},
		});
		admissionSession.current = harness.session;
		admissionSession.current.commitTodoPhases(session.getTodoPhases());
		return admissionSession.current;
	}

	it("nudges immediately for planning debt and rearms when new debt is discovered", () => {
		session.setTodoPhases([
			{
				name: "Refactor pass",
				tasks: [{ content: "Missing estimate", status: "pending" }],
			},
		]);
		const first = drainNudges();
		expect(first).toHaveLength(1);
		expect(first[0]?.display).toBe(false);
		expect(drainNudges()).toEqual([]);

		session.setTodoPhases([
			{
				name: "Refactor pass",
				tasks: [
					{
						content: "Planned acceptance slice",
						status: "pending",
						schedule: {
							dependencies: [],
							estimate: {
								optimisticSeconds: 60,
								likelySeconds: 120,
								pessimisticSeconds: 300,
								confidence: "medium",
								basis: "Synthetic bounded task",
								updatedAt: Date.now(),
							},
						},
					},
					{ content: "Newly discovered acceptance slice", status: "pending" },
				],
			},
		]);
		expect(drainNudges()).toHaveLength(1);
		expect(reminders).toEqual([]);
	});

	it("suppresses an identical mutation-window nudge until the content changes", () => {
		emit("edit", THRESHOLD);
		const first = drainNudges();
		expect(first).toHaveLength(1);
		emit("edit", THRESHOLD);
		expect(drainNudges()).toEqual([]);

		const phases = session.getTodoPhases();
		delete phases[0].tasks[1].schedule;
		session.setTodoPhases(phases);
		const changed = drainNudges();
		expect(changed).toHaveLength(1);
		expect(changed[0]?.content).not.toEqual(first[0]?.content);
		expect(reminders).toEqual([]);
	});

	it("re-delivers the same nudge after compaction without lifting the per-cycle cap", () => {
		let fired = 0;
		const MAX_PER_CYCLE = 2;
		// Each compaction forgets the earlier nudge, so identical content is delivered again —
		// but only up to the per-cycle cap, which compaction must not reset.
		for (let cycle = 0; cycle < MAX_PER_CYCLE + 2; cycle++) {
			emit("edit", THRESHOLD);
			if (cycle > 0) compact();
			fired += drainNudges().length;
		}
		expect(fired).toBe(MAX_PER_CYCLE);
		expect(reminders).toEqual([]);
	});

	it("re-delivers an identical nudge after the session tree is switched to before the last nudge", async () => {
		emit("edit", THRESHOLD);
		const first = drainNudges();
		expect(first).toHaveLength(1);

		const nudgeEntry = session.sessionManager.getLatestBranchMatching(
			metadata => metadata.type === "custom_message" && metadata.customType === NUDGE_TYPE,
		);
		expect(nudgeEntry?.parentId).toBeTruthy();
		await session.navigateTree(nudgeEntry!.parentId!);

		emit("edit", THRESHOLD);
		const second = drainNudges();
		expect(second).toHaveLength(1);
		expect(second[0]?.content).toEqual(first[0]?.content);
	});

	/**
	 * Fires one ignored nudge per runway; returns how many fired. The session is compacted between
	 * runways because an identical nudge is otherwise suppressed until its content changes.
	 */
	function ignoreNudges(runways: number[]): number {
		let fired = 0;
		for (const [index, runway] of runways.entries()) {
			emit("edit", runway);
			if (index > 0) compact();
			fired += drainNudges().length;
		}
		return fired;
	}

	it.each([
		[
			"read-only exploration",
			[
				["grep", THRESHOLD],
				["read", THRESHOLD * 2],
			],
		],
		["mutations below the threshold", [["edit", THRESHOLD - 1]]],
		[
			"a `todo` call resetting the counter mid-window",
			[
				["write", THRESHOLD - 1],
				["todo", 1],
				["write", THRESHOLD - 1],
			],
		],
	] as const)("stays silent for %s", (_label, steps) => {
		for (const [tool, count] of steps) emit(tool, count);
		expect(drainNudges()).toEqual([]);
		expect(reminders).toEqual([]);
	});

	it("errored mutating results do not tick the counter", () => {
		emit("bash", THRESHOLD, { isError: true });
		expect(drainNudges()).toEqual([]);
	});

	it("injects a hidden custom nudge at the threshold — no event, no render", () => {
		emit("edit", THRESHOLD);
		const nudges = drainNudges();
		expect(nudges.length).toBe(1);
		expect(nudges[0].display).toBe(false);
		const text = typeof nudges[0].content === "string" ? nudges[0].content : "";
		expect(text).toContain("<system-reminder>");
		expect(text).toContain("3 todo items");
		// Gentle hint, not the stop-time ladder: no per-task enumeration, no attempt counter.
		expect(text).not.toContain("Sweep call sites");
		expect(text).not.toMatch(/reminder \d\/\d/i);
		expect(reminders).toEqual([]);
		// The counter reset: an immediate re-poll does not re-inject.
		expect(drainNudges()).toEqual([]);
	});

	it("capped (default) stops after two unanswered nudges per prompt cycle", () => {
		expect(cfgTodoMidRunNudges.get(settings)).toBe("capped");
		expect(ignoreNudges(Array(4).fill(THRESHOLD))).toBe(2);
		emit("edit", CEILING);
		expect(drainNudges()).toEqual([]);
		expect(reminders).toEqual([]);
	});

	it("backoff doubles the runway after each ignored nudge, then settles at the ceiling", () => {
		cfgTodoMidRunNudges.set(settings, "backoff");
		for (const runway of [THRESHOLD, THRESHOLD * 2, THRESHOLD * 4, THRESHOLD * 8, CEILING]) {
			emit("edit", runway - 1);
			expect(drainNudges()).toEqual([]);
			emit("edit", 1);
			expect(drainNudges().map(nudge => nudge.display)).toEqual([false]);
			expect(drainNudges()).toEqual([]);
		}
		for (let cycle = 0; cycle < 2; cycle++) {
			emit("edit", CEILING);
			expect(drainNudges().length).toBe(1);
		}
		expect(reminders).toEqual([]);
	});

	it.each([
		["capped", [THRESHOLD, THRESHOLD]],
		["backoff", [THRESHOLD, THRESHOLD * 2]],
	] as const)("%s: only a todo state write re-arms the nudge budget", (mode, runways) => {
		cfgTodoMidRunNudges.set(settings, mode);
		expect(ignoreNudges([...runways])).toBe(2);
		// Neither a view, a failed attempt, nor a details-less (Cursor read snapshot) result wrote
		// state; for backoff each check stays below the next runway (48).
		for (const result of [
			{ details: { op: "view", phases: [] } },
			{ isError: true, details: { op: "done", phases: [] } },
			{},
		]) {
			emit("todo", 1, result);
			emit("edit", THRESHOLD);
			expect(drainNudges()).toEqual([]);
		}
		// The agent acted on a nudge and wrote todo state — the path native, Cursor, and bridged calls share.
		session.setTodoPhases([{ name: "Refactor pass", tasks: [{ content: "Sweep call sites", status: "pending" }] }]);
		emit("edit", THRESHOLD);
		expect(drainNudges().length).toBe(1);
		expect(reminders).toEqual([]);
	});

	it("off never nudges, and a mode change applies on the next nudge decision", () => {
		cfgTodoMidRunNudges.set(settings, "off");
		expect(ignoreNudges(Array(4).fill(CEILING))).toBe(0);
		expect(reminders).toEqual([]);
		cfgTodoMidRunNudges.set(settings, "capped");
		expect(drainNudges().length).toBe(1);
	});

	it("stays silent when `todo` is not in the active-tool list, even if `todo.enabled` is still on", async () => {
		// Asking the model to call a tool missing from its schema would produce fabricated tool calls.
		await session.setActiveToolsByName([]);
		emit("edit", THRESHOLD);
		expect(drainNudges()).toEqual([]);
		expect(reminders).toEqual([]);
	});

	it("does not spend the pre-stop mutation count immediately after a stop-time reminder", async () => {
		vi.spyOn(session.agent, "continue").mockResolvedValue();
		emit("edit", THRESHOLD - 1);
		emitTextStop(session, "paused for instruction");
		await session.waitForIdle();
		// The stop-time path is the user-visible ladder: it emits the event and resets the counter.
		expect(reminders).toEqual([1]);
		emit("edit", 1);
		expect(drainNudges()).toEqual([]);
		expect(reminders).toEqual([1]);
	});

	it("blocks initial direct and eval writes until the whole plan is estimated", async () => {
		const admissionSession = setupAdmissionTools();
		const direct = admissionSession.agent.state.tools.find(tool => tool.name === "write")!;
		const bridged = admissionSession.getToolForEvalBridge("write")!;
		const path = `${tempDir.path()}/admission.txt`;
		await Bun.write(path, "original");
		const phases = admissionSession.getTodoPhases();
		phases[0].tasks[1].status = "blocked";
		phases[0].tasks[1].blocker = "External approval";
		const savedSchedule = phases[0].tasks[1].schedule;
		delete phases[0].tasks[1].schedule;
		admissionSession.setTodoPhases(phases);
		await expect(direct.execute("direct-debt", { path, content: "bad direct" })).rejects.toThrow();
		await expect(bridged.execute("eval-debt", { path, content: "bad eval" })).rejects.toThrow();
		expect(await Bun.file(path).text()).toBe("original");
		phases[0].tasks[1].schedule = savedSchedule;
		admissionSession.setTodoPhases(phases);
		await bridged.execute("scheduled-blocked", { path, content: "recovered" });
		expect(await Bun.file(path).text()).toBe("recovered");
	});

	it("keeps task dispatch available while planning debt blocks ordinary writes", async () => {
		const admissionSession = setupAdmissionTools();
		const directWrite = admissionSession.agent.state.tools.find(tool => tool.name === "write")!;
		const task = admissionSession.agent.state.tools.find(tool => tool.name === "task")!;
		const path = `${tempDir.path()}/admission-task.txt`;
		await Bun.write(path, "original");
		const phases = admissionSession.getTodoPhases();
		delete phases[0].tasks[1].schedule;
		admissionSession.setTodoPhases(phases);

		const refusal = await directWrite.execute("write-debt", { path, content: "bad write" }).then(
			() => "",
			error => (error instanceof Error ? error.message : String(error)),
		);
		const firstLine = refusal.split("\n")[0]!;
		expect(firstLine.length).toBeLessThanOrEqual(100);
		expect(firstLine).toContain('Schedule "Update tests"');
		expect(firstLine).toContain("estimate and dependencies");
		expect(firstLine).not.toStartWith("Complete whole-plan");
		expect(refusal).toContain("Every non-read tool is refused");
		await expect(task.execute("task-debt", {})).resolves.toEqual({
			content: [{ type: "text", text: "task-ok" }],
		});
		expect(taskExecutions).toBe(1);
		expect(await Bun.file(path).text()).toBe("original");
	});

	it("lets read-only bash through while planning debt blocks mutating bash", async () => {
		const admissionSession = setupAdmissionTools();
		const bash = admissionSession.agent.state.tools.find(tool => tool.name === "bash")!;
		const phases = admissionSession.getTodoPhases();
		delete phases[0].tasks[1].schedule;
		admissionSession.setTodoPhases(phases);

		await expect(bash.execute("bash-read", { command: "git diff --stat | head" })).resolves.toEqual({
			content: [{ type: "text", text: "bash-ok" }],
		});
		expect(bashExecutions).toBe(1);
		await expect(bash.execute("bash-commit", { command: "git commit -m x" })).rejects.toThrow(
			'Schedule "Update tests" first',
		);
		await expect(bash.execute("bash-redirect", { command: "ls > f" })).rejects.toThrow(
			'Schedule "Update tests" first',
		);
		expect(bashExecutions).toBe(1);
	});
});
