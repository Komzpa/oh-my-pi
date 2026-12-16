import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import type { TodoItem, TodoPhase, TodoStatus } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import {
	appendRequirementsSnapshot,
	classifyRequirement,
	createRequirementCandidates,
	REQUIREMENTS_LEDGER_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/tools/requirements-ledger";
import { cfgTasksTodoClearDelay } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { forecastTodoPlan } from "@oh-my-pi/pi-coding-agent/tools/todo-schedule";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ThemeSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { StatusHud, SubagentHud, TodoHud } from "../src/ui/dock";
import { getCurrentThemeName, setTheme } from "../src/ui/theme/service";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeTerminal, renderRows } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

const FORECAST_TEST_NOW = Date.parse("2026-09-23T09:00:00.000Z");

/** One phase whose tasks map content → status. */
function todos(name: string, tasks: Record<string, TodoStatus>): TodoPhase[] {
	return [{ name, tasks: Object.entries(tasks).map(([content, status]) => ({ content, status })) }];
}

function scheduleWithEstimate(updatedAt: number): NonNullable<TodoItem["schedule"]> {
	return {
		dependencies: [],
		owner: "WorkerA",
		estimate: {
			optimisticSeconds: 60,
			likelySeconds: 90,
			pessimisticSeconds: 150,
			confidence: "high",
			basis: "estimated from the implementation scope",
			updatedAt,
		},
	};
}

function todoRows(mode: InteractiveMode, columns = 120): string[] {
	return renderRows(() => TodoHud({ model: mode.hud.todo }), columns);
}

function subagentRows(mode: InteractiveMode, columns = 120): string[] {
	return renderRows(() => SubagentHud({ model: mode.hud.subagents }), columns);
}

/** The status row's last line, plain. */
function statusLine(mode: InteractiveMode, columns = 100): string {
	return Bun.stripANSI(renderRows(() => StatusHud({ model: mode.hud.status }), columns).at(-1) ?? "");
}

describe("InteractiveMode todo HUD", () => {
	// The compact todo follows the terminal's height: the shell runs on a terminal the tests resize.
	const harness = useModeHarness({ eventBus: true, terminal: { columns: 120, rows: 24 } });
	let session: AgentSession;
	let mode: InteractiveMode;
	const extraModes: InteractiveMode[] = [];

	beforeEach(() => {
		({ mode, session } = harness);
	});

	afterEach(async () => {
		mode.todoExpanded = false;
		session.setTodoPhases([]);
		mode.setTodos([]);
		vi.useRealTimers();
		setSystemTime();
		vi.restoreAllMocks();
		for (const extra of extraModes.splice(0)) {
			extra.stop();
			await extra.session.dispose();
		}
	});

	const render = (columns = 120) => Bun.stripANSI(todoRows(mode, columns).join("\n"));
	const setDelay = (delay: number) => cfgTasksTodoClearDelay.override(session.settings, delay);
	const setModeTodos = (phases: TodoItem[] | TodoPhase[]) => {
		const normalized =
			phases.length > 0 && "tasks" in phases[0]
				? (phases as TodoPhase[])
				: [{ name: "Todos", tasks: phases as TodoItem[] }];
		session.setTodoPhases(normalized);
		mode.setTodos(phases);
	};
	const setExpandedModeTodos = (phases: TodoPhase[]) => {
		mode.todoExpanded = true;
		setModeTodos(phases);
	};
	const newSession = (sessionManager: SessionManager) =>
		new AgentSession({
			agent: new Agent({ initialState: { model: harness.model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: harness.modelRegistry,
		});

	async function setTerminalRows(rows: number, columns = 120): Promise<void> {
		harness.term.start();
		harness.term.resize(columns, rows);
		await harness.term.waitFor(() => mode.shell.size().rows === rows);
	}

	/** A canonical `user_todo_edit`, applied to the session and the HUD. */
	function commit(phases: TodoPhase[]): string {
		const id = session.sessionManager.appendCustomEntry("user_todo_edit", { phases });
		session.setTodoPhases(phases);
		mode.setTodos(phases);
		return id;
	}

	async function settle(): Promise<void> {
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
	}

	const customEntries = (customType?: string) =>
		session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && (customType === undefined || entry.customType === customType))
			.map(entry => entry.id);

	/** Rebuilds session and mode from the persisted session file. */
	async function reopen(): Promise<void> {
		await session.sessionManager.flush();
		session = newSession(await SessionManager.open(session.sessionManager.getSessionFile()!));
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		extraModes.push(mode);
		await mode.reloadTodos();
	}

	it("preserves row bindings and leaves requirement-linked rows open during subagent reconciliation", async () => {
		setDelay(-1);
		const cwd = harness.dir;
		const phases = [
			{
				name: "Implementation",
				tasks: [
					{
						content: "linked row",
						status: "pending",
						schedule: { owner: "Auditor", resources: [cwd] },
						artifactCwd: cwd,
						artifactOwner: "Worker",
					},
					{
						content: "unlinked row",
						status: "blocked",
						blocker: "waiting for worker",
						schedule: { owner: "Worker", resources: [cwd] },
						artifactCwd: cwd,
						artifactOwner: "Worker",
					},
				],
			},
		] as unknown as TodoPhase[];
		commit(phases);
		const linked = classifyRequirement(
			createRequirementCandidates(
				[],
				["Keep the linked row open until its audit passes"],
				"2026-10-25T12:00:00.000Z",
			),
			"R1",
			"linked",
			{ rows: ["linked row"] },
		);
		if ("error" in linked) throw new Error(linked.error);
		appendRequirementsSnapshot(
			{ appendEntry: (customType, data) => session.sessionManager.appendCustomEntry(customType, data) },
			linked.requirements,
		);
		mode.setTodos(session.getTodoPhases());
		await mode.init();

		vi.useFakeTimers();
		harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "Worker",
			index: 0,
			agent: "task",
			description: "linked row and unlinked row",
			status: "completed",
			detached: true,
		});
		vi.advanceTimersByTime(100);
		await settle();

		const result = session.getTodoPhases()[0]?.tasks;
		expect(result?.[0]).toMatchObject({
			content: "linked row",
			status: "pending",
			artifactCwd: cwd,
			artifactOwner: "Worker",
		});
		expect(result?.[1]).toMatchObject({
			content: "unlinked row",
			status: "blocked",
			schedule: { owner: "Worker", resources: [cwd] },
			artifactCwd: cwd,
			artifactOwner: "Worker",
		});
		expect(result?.[1]?.blocker).toBe("waiting for worker");
		appendRequirementsSnapshot(
			{ appendEntry: (customType, data) => session.sessionManager.appendCustomEntry(customType, data) },
			[],
		);
	});

	it.each([
		[0, false],
		[-1, true],
	])(
		"with clear delay %d, a settled list keeps closed todos visible (%p) and history untouched",
		async (delay, visible) => {
			vi.useFakeTimers();
			setDelay(delay);
			const phases = todos("Implementation", { "done task": "completed", "abandoned task": "abandoned" });
			commit(phases);
			vi.advanceTimersByTime(0);
			await settle();
			expect(render().includes("done task")).toBe(visible);
			expect(render().includes("abandoned task")).toBe(visible);
			if (!visible) expect(statusLine(mode, 120)).not.toContain("TODO");
			expect(session.getTodoPhases()).toEqual(phases);
		},
	);

	// Auto-clear on an unsettled list deleted a mid-plan's finished tasks from the HUD:
	// the counter reset and the stage renumbered. It may only fire on a settled list.
	it.each([1, 0])("keeps an unfinished plan's progress with clear delay %d", delay => {
		vi.useFakeTimers();
		setDelay(delay);
		setModeTodos(
			todos("Implementation", { done: "completed", abandoned: "abandoned", "current task": "in_progress" }),
		);
		vi.advanceTimersByTime(60_000);
		// Abandoned counts: the walking viewport hides closed tasks, so the counter is their only trace.
		expect(render()).toContain("2/3");
		expect(render()).toContain("current task");
	});

	it("renders session todos after global settings are reset", async () => {
		resetSettingsForTest();
		try {
			setModeTodos([{ name: "Active", tasks: [{ content: "Keep the session plan", status: "pending" }] }]);
			expect(render()).toContain("Keep the session plan");
		} finally {
			await Settings.init({ inMemory: true, cwd: harness.dir });
		}
	});

	it("renders a concise ETA and task forecast in normal and compact TODO views", async () => {
		vi.useFakeTimers();
		setSystemTime(new Date(FORECAST_TEST_NOW));
		setDelay(-1);
		const phases: TodoPhase[] = [
			{
				name: "Implementation",
				tasks: [
					{ content: "planned task", status: "in_progress", schedule: scheduleWithEstimate(FORECAST_TEST_NOW) },
				],
			},
		];
		setModeTodos(phases);

		const rendered = render().toLowerCase();
		expect(rendered).toContain("eta");
		expect(rendered).toContain("critical");
		expect(rendered).toContain("planned task");

		await setTerminalRows(15, 160);
		const compact = statusLine(mode, 160).toLowerCase();
		expect(compact).toContain("eta");
		expect(compact).toContain("critical");

		await setTerminalRows(24, 120);
		mode.todoExpanded = true;
		setModeTodos(phases);
		const expanded = render().toLowerCase();
		expect(expanded).toContain("workera");
		expect(expanded).not.toMatch(/fixed-path|p95|cpm|confidence|float|eta eta/);
	});

	it("compacts blocked and prerequisite reasons in the HUD and restores them when expanded", () => {
		setDelay(-1);
		const reason = "waiting for the upstream worker to finish its unusually long review";
		const phases: TodoPhase[] = [
			{
				name: "Implementation",
				tasks: [
					{ content: "Blocked item", status: "blocked", blocker: reason },
					{ content: "Waiting item", status: "pending", schedule: { dependencies: ["Blocked item"] } },
				],
			},
		];
		mode.todoExpanded = false;
		setModeTodos(phases);

		const compact = render();
		const compactLines = compact.split("\n");
		expect(compactLines.filter(line => line.includes("needs unblock:")).length).toBe(1);
		expect(compactLines.filter(line => line.includes("awaits prerequisite:")).length).toBe(1);
		expect(compact).toContain("waiting for the upstream");
		expect(compact).toContain("…");
		expect(compact).not.toContain(reason);

		mode.todoExpanded = true;
		setModeTodos(phases);
		const expanded = render(240).replace(/\s+/g, " ");
		expect(expanded).toContain(`Blocked item: ${reason}`);
		expect(expanded).toContain(`needs unblock: ${reason}`);
		expect(expanded).toContain(reason);
	});

	it("retains unresolved task state and sanitized expanded schedule metadata", () => {
		setDelay(-1);
		mode.todoExpanded = true;
		const phases: TodoPhase[] = [
			{
				name: "Implementation",
				tasks: [
					{
						content: "unestimated task",
						status: "pending",
						schedule: {
							owner: `${String.fromCharCode(27)}]0;unsafe${String.fromCharCode(7)}WorkerB`,
							dependencies: ["upstream task"],
						},
					},
				],
			},
		];
		setModeTodos(phases);

		const row = forecastTodoPlan(phases, { now: FORECAST_TEST_NOW }).rows[0];
		expect(row).toMatchObject({ status: "pending", estimateRequired: true });
		expect([row.resourceFinish, row.expectedResourceFinish, row.earliestFinish]).toEqual([
			undefined,
			undefined,
			undefined,
		]);
		const raw = todoRows(mode).join("\n");
		const rendered = Bun.stripANSI(raw).toLowerCase();
		expect(rendered).not.toMatch(/\b\d{2}:\d{2}\b/);
		expect(rendered).toContain("workerb");
		expect(raw).not.toContain(`${String.fromCharCode(27)}]0;`);
	});

	it("keeps the later active section visible and its ETA fixed when wall clock advances", () => {
		vi.useFakeTimers();
		setSystemTime(new Date(FORECAST_TEST_NOW));
		setDelay(-1);
		const phases: TodoPhase[] = [
			{ name: "Earlier pending", tasks: [{ content: "later work", status: "pending" }] },
			{
				name: "Current repair",
				tasks: [
					{
						content: "visible current work",
						status: "in_progress",
						schedule: scheduleWithEstimate(FORECAST_TEST_NOW),
					},
				],
			},
		];
		setExpandedModeTodos(phases);
		const before = render();
		expect(before).toContain("II. Current repair");
		expect(before).toContain("visible current work");
		const beforeEta = forecastTodoPlan(phases, { now: FORECAST_TEST_NOW }).rows.find(
			row => row.content === "visible current work",
		)?.resourceFinish;
		expect(beforeEta).toBeDefined();
		vi.advanceTimersByTime(180_000);
		const after = render();
		expect(after).toContain("visible current work");
		const laterRow = forecastTodoPlan(phases, { now: FORECAST_TEST_NOW + 180_000 }).rows.find(
			row => row.content === "visible current work",
		);
		expect(laterRow?.resourceFinish).toBe(beforeEta);
		expect(laterRow?.overdue).toBe(true);
		expect(phases[1].tasks[0].schedule?.estimate?.updatedAt).toBe(FORECAST_TEST_NOW);
	});

	it("uses the active native goal deadline to report an overdue TODO forecast", () => {
		vi.useFakeTimers();
		setSystemTime(new Date(FORECAST_TEST_NOW));
		setDelay(-1);
		const goalId = "todo-render-deadline-test";
		session.sessionManager.appendCustomEntry("pi-goal-state", {
			goal: { id: goalId, createdAt: FORECAST_TEST_NOW - 60_000, status: "active" },
		});
		session.sessionManager.appendCustomEntry("reemxy-goal-deadlines", {
			version: 1,
			goalId,
			goalStartedAt: Math.floor((FORECAST_TEST_NOW - 60_000) / 1000),
			timezone: "UTC",
			active: true,
			stages: [
				{
					id: "ship",
					label: "Ship",
					expectedResult: "Verified",
					deadlineAt: Math.floor((FORECAST_TEST_NOW - 60_000) / 1000),
				},
			],
		});

		try {
			setModeTodos([
				{
					name: "Implementation",
					tasks: [
						{
							content: "deliver after deadline",
							status: "in_progress",
							schedule: scheduleWithEstimate(FORECAST_TEST_NOW),
						},
					],
				},
			]);
			expect(render().toLowerCase()).toContain("overdue");
		} finally {
			session.sessionManager.appendCustomEntry("pi-goal-state", { goal: null });
		}
	});

	it("reloads the visible HUD from the explicitly attached session", async () => {
		setDelay(-1);
		const focused = newSession(SessionManager.inMemory(harness.dir));
		commit(todos("Main plan", { "stale main task": "in_progress" }));
		focused.setTodoPhases([
			{
				name: "Worker plan",
				tasks: [
					{ content: "finished", status: "completed" },
					{
						content: "current worker task",
						status: "in_progress",
						schedule: scheduleWithEstimate(Date.now()),
					},
				],
			},
		]);

		await mode.reloadTodos(focused);
		await focused.dispose();
		expect(render()).toContain("Worker plan");
		expect(render()).toContain("1/2");
		expect(render()).toContain("current worker task");
		expect(render()).not.toContain("stale main task");
	});

	it("keeps TODOs open after worker completion and preserves the active worker HUD", async () => {
		setDelay(-1);
		const phases: TodoPhase[] = [
			{
				name: "Implementation",
				tasks: [
					{ content: "Fix review comments", status: "pending" },
					{ content: "Fix review comments", status: "in_progress" },
					{ content: "Fix review comments", status: "blocked", blocker: "waiting on ReviewFixer" },
				],
			},
		];
		const planEntryId = commit(phases);
		await mode.init();
		vi.useFakeTimers();
		harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "ReviewFixer",
			index: 0,
			agent: "task",
			description: "Fix review comments",
			status: "completed",
			detached: true,
		});
		harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "NeighborWorker",
			index: 1,
			agent: "task",
			description: "Inspect adjacent work",
			status: "started",
			detached: true,
		});
		vi.advanceTimersByTime(100);
		await settle();

		// A finished subagent is not a `todo done`: the plan stays open and history untouched.
		expect(session.getTodoPhases()).toEqual(phases);
		expect(customEntries()).toEqual([planEntryId]);
		expect(render()).toContain("Fix review comments");
		expect(render()).toContain("unassigned workers");
		expect(render()).toContain("Inspect adjacent work");
		const pinnedWorkers = Bun.stripANSI(subagentRows(mode).join("\n"));
		expect(pinnedWorkers).not.toContain("Subagents");
		expect(pinnedWorkers).not.toContain("NeighborWorker");
	});

	it("completes and auto-dismisses only after an explicit Main TODO done command", async () => {
		setDelay(1);
		mode.todoExpanded = true;
		const startedAt = Date.now() - 60_000;
		const phases: TodoPhase[] = [
			{
				name: "Implementation",
				tasks: [
					{
						content: "Fix review comments",
						status: "in_progress",
						schedule: { ...scheduleWithEstimate(startedAt), startedAt },
					},
				],
			},
		];
		commit(phases);
		await mode.init();
		vi.useFakeTimers();
		await mode.handleTodoCommand("done Fix review comments");
		expect(session.getTodoPhases()[0]?.tasks[0]?.status).toBe("completed");
		expect(render()).toContain("Fix review comments");
		vi.advanceTimersByTime(999);
		expect(render()).toContain("Fix review comments");
		vi.advanceTimersByTime(1);
		await settle();
		const completedForecast = forecastTodoPlan(session.getTodoPhases(), { now: Date.now() });
		expect(completedForecast.rows[0]?.finishedAt).toBeGreaterThan(startedAt);
		expect(completedForecast.rows[0]?.earliestStart).toBe(startedAt);
		expect(render()).toBe("");
	});

	it("does not persist a stale reveal after the owning snapshot changes", async () => {
		vi.useFakeTimers();
		const settled = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockReturnValue(settled.promise);
		mode.setTodos(todos("Old", { old: "completed" }));
		mode.setTodoExpanded(true);
		mode.setTodos(todos("New", { new: "in_progress" }));
		settled.resolve();
		await Promise.resolve();
		expect(customEntries("todo_hud_state")).toEqual([]);
		expect(render()).toContain("new");
	});

	it("keeps a newer canonical TODO edit after an older result finishes persisting", async () => {
		const settled = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockReturnValue(settled.promise);
		const older = todos("Old", { "old task": "in_progress" });
		const newer = todos("New", { "new task": "in_progress" });
		session.setTodoPhases(older);
		mode.setTodos(older);
		const pending = mode.eventController.handleEvent({
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "todo",
				toolCallId: "old-todo",
				content: [],
				isError: false,
				timestamp: Date.now(),
				details: { phases: older },
			},
		});
		commit(newer);
		settled.resolve();
		await pending;
		expect(session.getTodoPhases()).toEqual(newer);
		expect(render()).toContain("new task");
		expect(render()).not.toContain("old task");
	});

	it("cancels an old dismissal timer when a replacement plan becomes visible", async () => {
		vi.useFakeTimers();
		setDelay(1);
		const completed = todos("Old", { old: "completed" });
		session.sessionManager.appendCustomEntry("user_todo_edit", { phases: completed });
		mode.setTodos(completed);
		vi.advanceTimersByTime(500);
		mode.setTodos(todos("New", { new: "in_progress" }));
		vi.advanceTimersByTime(1000);
		await Promise.resolve();
		expect(render()).toContain("new");
		expect(render()).not.toContain("old");
	});

	it("dismisses closed todos only once the delay elapses, treating identical edits as new snapshots", async () => {
		vi.useFakeTimers();
		setDelay(1);
		const phases = todos("Done", { "same task": "completed" });
		const ids: string[] = [];
		for (let i = 0; i < 2; i++) {
			ids.push(commit(phases));
			vi.advanceTimersByTime(999);
			expect(render()).toContain("same task");
			vi.advanceTimersByTime(1);
			await settle();
			expect(render()).toBe("");
		}
		expect(ids[1]).not.toBe(ids[0]);
		expect(session.getTodoPhases()).toEqual(phases);
		expect(customEntries("user_todo_edit")).toEqual(ids);
	});

	it("does not carry a pending dismissal into a new session with identical todos", async () => {
		vi.useFakeTimers();
		setDelay(1);
		const settled = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockReturnValue(settled.promise);
		const phases = todos("Done", { "same task": "completed" });
		commit(phases);
		const oldSessionId = session.sessionManager.getSessionId();
		vi.advanceTimersByTime(1000);

		await session.sessionManager.newSession();
		const newEntryId = commit(phases);
		expect(session.sessionManager.getSessionId()).not.toBe(oldSessionId);
		settled.resolve();
		await Promise.resolve();
		await session.sessionManager.flush();
		await Promise.resolve();
		expect(render()).toContain("same task");
		expect(session.getTodoPhases()).toEqual(phases);
		expect(session.sessionManager.getBranch().map(entry => entry.id)).toEqual([newEntryId]);
	});

	it("persists dismissal and explicit reveal across fresh session loads without losing tasks", async () => {
		vi.useFakeTimers();
		setDelay(0);
		const phases: TodoPhase[] = [
			{
				name: "Done",
				tasks: [{ content: "ship", status: "completed", schedule: scheduleWithEstimate(Date.now()) }],
			},
		];
		session.sessionManager.appendMessage(createAssistantMessage("Finished the plan."));
		commit(phases);
		vi.advanceTimersByTime(0);
		await settle();
		expect(render()).toBe("");

		await reopen();
		expect(render()).toBe("");
		expect(session.getTodoPhases()).toEqual(phases);
		mode.todoExpanded = true;
		await mode.handleTodoCommand("expand");
		expect(render()).toContain("ship");

		await reopen();
		expect(render()).toContain("ship");
		expect(session.getTodoPhases()).toEqual(phases);
	});

	it("bounds the ledger HUD while keeping the full plan available when expanded", async () => {
		await setTerminalRows(18);
		const tasks: TodoItem[] = Array.from({ length: 20 }, (_, index) => ({
			content: `Ledger work ${index}`,
			status: "pending",
		}));
		session.sessionManager.appendCustomEntry("requirements_ledger", {
			requirements: [{ classification: "accepted", rows: tasks.map(task => task.content) }],
		});
		setModeTodos([{ name: "Ledger phase", tasks }]);
		const collapsed = render();
		expect(collapsed).toContain("20 open");
		expect(collapsed).toContain("requirements");
		expect(collapsed).toContain("more rows");
		expect(collapsed).not.toContain("Ledger work 19");
		expect(todoRows(mode).length).toBeLessThanOrEqual(18);
		mode.setTodoExpanded(true);
		expect(render()).toContain("Ledger work 19");
	});

	it("marks the matching in-progress todo row when its worker has no recent commit", async () => {
		await mode.init();
		setDelay(-1);
		vi.useFakeTimers();
		const content = "Implement worker result";
		setExpandedModeTodos([{ name: "Implementation", tasks: [{ content, status: "in_progress" }] }]);
		const registry = AgentRegistry.global();
		const id = "NoCommitWorker";
		const ref = registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session,
			status: "running",
		});
		const entry = registry.get(id) as { worktreeWarning?: { minutes: number; lastLine?: string; row?: string } };
		if (!entry) throw new Error(`agent ${id} is not registered`);
		entry.worktreeWarning = { minutes: 17, lastLine: "bash bun test", row: content };
		harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			index: 0,
			agent: "task",
			description: content,
			status: "started",
			detached: true,
		});
		vi.advanceTimersByTime(100);
		try {
			expect(render()).toContain("⚠ 17m no commit");
			setModeTodos([{ name: "Implementation", tasks: [{ content: "Unowned task", status: "in_progress" }] }]);
			expect(render()).not.toContain("⚠ 17m no commit");
		} finally {
			harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id,
				index: 0,
				agent: "task",
				description: content,
				status: "completed",
				detached: true,
			});
			vi.advanceTimersByTime(100);
			registry.unregister(id, ref);
		}
	});

	it("shows a TODO-owned worker once and lists an unowned worker under TODO", async () => {
		await mode.init();
		vi.useFakeTimers();
		setDelay(-1);
		const content = "Implement owned row";
		setModeTodos([{ name: "Implementation", tasks: [{ content, status: "in_progress" }] }]);
		const registry = AgentRegistry.global();
		const ownedId = "OwnedWorker";
		const unownedId = "UnownedWorker";
		const ownedRef = registry.register({
			id: ownedId,
			displayName: ownedId,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session,
			status: "running",
		});
		const unownedRef = registry.register({
			id: unownedId,
			displayName: unownedId,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session,
			status: "running",
		});
		for (const [id, description] of [
			[ownedId, content],
			[unownedId, "Review an unrelated file"],
		]) {
			harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id,
				index: 0,
				agent: "task",
				description,
				status: "started",
				detached: true,
			});
		}
		vi.advanceTimersByTime(100);
		try {
			const todo = render();
			const subagents = Bun.stripANSI(subagentRows(mode).join("\n"));
			const rendered = `${todo}\n${subagents}`;
			expect(rendered).toContain("OwnedWorker");
			expect(rendered.match(/OwnedWorker/g)).toHaveLength(1);
			expect(todo).toContain("OwnedWorker");
			expect(todo).toContain("UnownedWorker");
			expect(subagents).not.toContain("OwnedWorker");
			expect(subagents).not.toContain("UnownedWorker");
		} finally {
			for (const id of [ownedId, unownedId])
				harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
					id,
					index: 0,
					agent: "task",
					description: "",
					status: "completed",
					detached: true,
				});
			registry.unregister(ownedId, ownedRef);
			registry.unregister(unownedId, unownedRef);
		}
	});

	it("keeps an owned in-progress row visible in a collapsed later stage", async () => {
		await mode.init();
		vi.useFakeTimers();
		setDelay(-1);
		const content = "Ship owned work";
		setModeTodos([
			{ name: "Current", tasks: [{ content: "Current pending work", status: "pending" }] },
			{
				name: "Background",
				tasks: [
					{ content, status: "in_progress" },
					{ content: "Unowned queued follow-up", status: "pending" },
				],
			},
		]);
		const registry = AgentRegistry.global();
		const id = "BackgroundWorker";
		const ref = registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session,
			status: "running",
		});
		harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			index: 0,
			agent: "task",
			description: content,
			status: "started",
			detached: true,
		});
		vi.advanceTimersByTime(100);
		try {
			mode.setTodoExpanded(false);
			const rendered = render();
			expect(rendered).toContain(id);
			expect(rendered).toContain(content);
			expect(rendered).toContain("Unowned queued follow-up");
		} finally {
			harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id,
				index: 0,
				agent: "task",
				description: content,
				status: "completed",
				detached: true,
			});
			vi.advanceTimersByTime(100);
			registry.unregister(id, ref);
		}
	});

	it("refreshes requirement counts on ledger append without replacing the collab append hook", () => {
		mode.setTodos([{ name: "Work", tasks: [{ content: "Build artifact", status: "pending" }] }]);
		const manager = session.sessionManager;
		const previousAppendHook = manager.onEntryAppended;
		const collabAppendHook = vi.fn();
		manager.onEntryAppended = collabAppendHook;
		try {
			expect(render()).not.toContain("req 1");
			manager.appendCustomEntry(REQUIREMENTS_LEDGER_CUSTOM_TYPE, {
				version: 1,
				requirements: createRequirementCandidates([], ["keep this ask"], "2026-09-28T12:00:00.000Z"),
			});
			expect(collabAppendHook).toHaveBeenCalledWith(
				expect.objectContaining({ type: "custom", customType: REQUIREMENTS_LEDGER_CUSTOM_TYPE }),
			);
			expect(render()).toContain("requirements 1: 0 passed · 1 open · 0 failed");
		} finally {
			manager.onEntryAppended = previousAppendHook;
			manager.appendCustomEntry(REQUIREMENTS_LEDGER_CUSTOM_TYPE, { version: 1, requirements: [] });
		}
	});

	it("reuses requirement counts across unchanged HUD renders and refreshes after append", () => {
		mode.setTodos([{ name: "Work", tasks: [{ content: "Build artifact", status: "pending" }] }]);
		const manager = session.sessionManager;
		const getBranch = vi.spyOn(manager, "getBranch");
		manager.appendCustomEntry(REQUIREMENTS_LEDGER_CUSTOM_TYPE, {
			version: 1,
			requirements: createRequirementCandidates([], ["first ask"], "2026-09-28T12:00:00.000Z"),
		});
		getBranch.mockClear();
		try {
			render();
			const initialReads = getBranch.mock.calls.length;
			for (let i = 0; i < 50; i++) render();
			expect(getBranch).toHaveBeenCalledTimes(initialReads);
			manager.appendCustomEntry(REQUIREMENTS_LEDGER_CUSTOM_TYPE, {
				version: 1,
				requirements: createRequirementCandidates([], ["first ask", "new ask"], "2026-09-28T12:01:00.000Z"),
			});
			expect(render()).toContain("requirements 2: 0 passed · 2 open · 0 failed");
		} finally {
			manager.appendCustomEntry(REQUIREMENTS_LEDGER_CUSTOM_TYPE, { version: 1, requirements: [] });
		}
	});

	it("renders requirement counts in the TODO HUD and compact header", async () => {
		setDelay(-1);
		const at = "2026-09-28T12:00:00.000Z";
		const requirements = [
			{ id: "R1", at, rawText: "candidate ask", classification: "candidate", rows: [] },
			{
				id: "R2",
				at,
				rawText: "passed ask",
				classification: "linked",
				rows: ["Build artifact"],
				verdict: {
					status: "pass",
					rawWords: "passed ask",
					evidence: "observed",
					artifact: "r2",
					workerId: "QA",
					auditor: "qa-auditor",
				},
			},
			{
				id: "R3",
				at,
				rawText: "failed ask",
				classification: "linked",
				rows: ["Build artifact"],
				verdict: { status: "fail", evidence: "broken", artifact: "r2", workerId: "QA" },
			},
			{
				id: "R4",
				at,
				rawText: "uncertain ask",
				classification: "linked",
				rows: ["Build artifact"],
				verdict: { status: "unverifiable", evidence: "missing access", artifact: "r2", workerId: "QA" },
			},
		];
		session.sessionManager.appendCustomEntry("requirements_ledger", { version: 1, requirements });
		try {
			mode.setTodos([{ name: "Work", tasks: [{ content: "Build artifact", status: "in_progress" }] }]);
			expect(render()).toContain("TODO · requirements 4: 1 passed · 2 open · 1 failed");
			await setTerminalRows(10, 180);
			expect(statusLine(mode, 180)).toContain("requirements 4: 1 passed · 2 open · 1 failed");
			await setTerminalRows(24, 120);
			// Lifecycle invalidation persists absence of the stale verdict, not a UI-only discount.
			session.sessionManager.appendCustomEntry("requirements_ledger", {
				version: 1,
				requirements: requirements.map(item => (item.id === "R2" ? { ...item, verdict: undefined } : item)),
			});
			mode.setTodos(session.getTodoPhases());
			expect(render()).toContain("requirements 4: 0 passed · 3 open · 1 failed");
		} finally {
			session.sessionManager.appendCustomEntry("requirements_ledger", { version: 1, requirements: [] });
		}
	});

	const rowsWith = (lines: string[], ...parts: string[]) => lines.some(line => parts.every(p => line.includes(p)));

	it("renders a Todos tree: active stage expanded with its progress, others collapsed, none when empty", () => {
		mode.setTodos([
			...todos("Foundation", { "first task": "completed", "second task": "in_progress", "third task": "pending" }),
			...todos("Verification", { "run tests": "pending" }),
		]);
		const lines = todoRows(mode, 80);

		// Unboxed, with a bare title; overall progress colors the spine, not the title.
		expect(lines).not.toContain("─".repeat(80));
		expect(lines.find(line => line.includes("TODO"))?.trim()).toBe("TODO");
		// The completed task stays as the active stage's lead row.
		expect(rowsWith(lines, "I. Foundation", "1/3")).toBe(true);
		// The test terminal draws no emoji, so one-cell icons render as their fallbacks.
		const drawn = new ThemeSymbols({ preset: currentTheme().symbols.preset });
		const second = lines.find(line => line.includes("second task"));
		expect(second).toContain(drawn.symbol("tree.branch"));
		expect(second).toContain(drawn.symbol("checkbox.unchecked"));
		expect(lines.find(line => line.includes("first task"))).toContain(drawn.symbol("checkbox.checked"));
		expect(rowsWith(lines, "third task")).toBe(true);
		expect(rowsWith(lines, "II. Verification", "0/1")).toBe(true);
		expect(rowsWith(lines, "run tests")).toBe(false);
		expect(rowsWith(lines, "more")).toBe(false);

		mode.setTodos([]);
		expect(todoRows(mode, 80)).toHaveLength(0);
	});

	it("omits the roman numeral for a lone stage and caps long stage lists with an overflow row", () => {
		mode.setTodos(todos("Tasks", { alpha: "pending", beta: "pending" }));
		let lines = todoRows(mode, 80);
		expect(lines.find(line => line.includes("TODO"))?.trim()).toBe("TODO");
		expect(rowsWith(lines, "Tasks", "0/2")).toBe(true);
		expect(rowsWith(lines, "I. Tasks")).toBe(false);
		expect(rowsWith(lines, "alpha")).toBe(true);

		// The active stage and the four after it render; the rest collapse into one row.
		const names = ["Discovery", "Two", "Three", "Four", "Five", "Six", "Seven"];
		mode.setTodos(names.flatMap(name => todos(name, { [`${name} task`]: "pending" })));
		lines = todoRows(mode, 80);
		expect(rowsWith(lines, "II. Two")).toBe(true);
		expect(rowsWith(lines, "V. Five")).toBe(true);
		expect(rowsWith(lines, "Six")).toBe(false);
		expect(rowsWith(lines, "2 more stages")).toBe(true);
		expect(lines.find(line => line.includes("TODO"))?.trim()).toBe("TODO");
	});

	it("bounds a multi-phase display and reports the hidden task count", async () => {
		await setTerminalRows(18);
		const stage = (name: string): TodoPhase => ({ name, tasks: [{ content: `${name} task`, status: "pending" }] });
		setModeTodos([
			stage("Discovery"),
			stage("Two"),
			stage("Three"),
			stage("Four"),
			stage("Five"),
			stage("Six"),
			stage("Seven"),
			stage("Eight"),
			stage("Nine"),
			stage("Ten"),
			stage("Eleven"),
			stage("Twelve"),
		]);
		const lines = render().split("\n");
		expect(lines.some(line => line.includes("II. Two"))).toBe(true);
		expect(lines.some(line => line.includes("IX. Nine"))).toBe(false);
		expect(lines.some(line => line.includes("Ten"))).toBe(false);
		expect(lines.some(line => line.includes("… 7 more stages"))).toBe(true);
		expect(lines.some(line => line.includes("4 more todos · /todo expand"))).toBe(true);
		const root = lines.find(line => line.includes("TODO"));
		expect(root).toContain("12 open");
	});

	it("sizes the collapsed todo window from the viewport instead of a fixed five", async () => {
		await setTerminalRows(40);
		setModeTodos([
			{
				name: "Tasks",
				tasks: Array.from({ length: 7 }, (_, index): TodoItem => ({
					content: `Fitted task ${index + 1}`,
					status: "pending",
				})),
			},
		]);
		const tall = render();
		for (let index = 1; index <= 7; index++) expect(tall).toContain(`Fitted task ${index}`);
		expect(tall).not.toContain("more todo");
		expect(todoRows(mode).length).toBeLessThanOrEqual(40);
	});

	it("keeps the collapsed window bounded with an overflow summary on a short viewport", async () => {
		await setTerminalRows(18);
		setModeTodos([
			{
				name: "Tasks",
				tasks: Array.from({ length: 20 }, (_, index): TodoItem => ({
					content: `Crowded task ${index + 1}`,
					status: "pending",
				})),
			},
		]);
		const short = render();
		expect(short).toContain("Crowded task 1");
		expect(short).not.toContain("Crowded task 2");
		expect(short).toContain("19 more todos · /todo expand");
		expect(todoRows(mode).length).toBeLessThanOrEqual(18);
	});

	it("accounts for every hidden task within the allocated panel", async () => {
		await setTerminalRows(18);
		setModeTodos([
			{
				name: "Tasks",
				tasks: Array.from({ length: 10 }, (_, index): TodoItem => ({
					content: `Task ${index + 1}`,
					status: index === 0 ? "in_progress" : "pending",
				})),
			},
		]);
		expect(render()).not.toContain("Task 10");
		expect(render()).toContain("9 more todos · /todo expand");

		setModeTodos([
			{
				name: "Tasks",
				tasks: Array.from({ length: 11 }, (_, index): TodoItem => ({
					content: `Task ${index + 1}`,
					status: index === 0 ? "in_progress" : "pending",
				})),
			},
		]);
		expect(render()).not.toContain("Task 11");
		expect(render()).toContain("10 more todos · /todo expand");
	});

	it("wraps a row wider than the panel beneath its own content instead of the panel edge", () => {
		mode.setTodos(
			todos("A stage whose name is far too long to fit on one sixty column row, stage-end", {
				finished: "completed",
				"a branch task described at such length that it has to wrap, branch-end": "in_progress",
				"the last task, also described at such length that it wraps, last-end": "pending",
			}),
		);
		const term = createTestTerminal(() => ({ main: TodoHud({ model: mode.hud.todo }) }), {
			columns: 60,
			rows: 200,
			theme: currentTheme(),
		});
		const styled = [...term.rows()];
		term.dispose();
		while (styled.length > 0 && Bun.stripANSI(styled.at(-1)!).trim() === "") styled.pop();
		const rows = styled.map(row => Bun.stripANSI(row).trimEnd());
		const indexOf = (part: string) => rows.findIndex(row => row.includes(part));
		const pad = " ".repeat(rows.find(row => row.trim() === "TODO")!.indexOf("TODO"));
		const symbols = currentTheme().symbols;
		const [branch, last, vertical] = (["tree.branch", "tree.last", "tree.vertical"] as const).map(name =>
			symbols.symbol(name),
		);
		const spine = `${pad} ${vertical}  `;
		/** Every continuation row of the logical row from `head` to `end` starts with `prefix`. */
		const expectHanging = (head: string, end: string, prefix: string) => {
			const continuations = rows.slice(indexOf(head) + 1, indexOf(end) + 1);
			expect(continuations.length).toBeGreaterThan(0);
			for (const row of continuations) expect(row).toMatch(new RegExp(`^${prefix}\\S`));
		};

		// A stage name hangs beneath itself beside the spine, which keeps the connector's
		// style instead of inheriting the bold name's weight.
		expectHanging("A stage whose", "stage-end", spine);
		const stageRow = indexOf("A stage whose");
		expect(styled[stageRow + 1]!.split(vertical)[0]).toBe(styled[stageRow]!.split(branch)[0]!);
		// A task hangs beneath its checkbox; the last task's rail ends while the spine continues.
		expect(rows[indexOf("a branch task")]).toStartWith(`${spine}${branch} `);
		expectHanging("a branch task", "branch-end", `${spine}${vertical}  `);
		expect(rows[indexOf("the last task")]).toStartWith(`${spine}${last} `);
		expectHanging("the last task", "last-end", `${spine}   `);
	});

	it("keeps a wrapped task hanging when a theme switch re-renders the panel", async () => {
		const long =
			"a task described at such length that it cannot fit on one row of the panel even at 120 columns, so it wraps";
		mode.setTodos(todos("Stage", { [long]: "in_progress", short: "pending" }));
		const before = todoRows(mode);
		const original = getCurrentThemeName() ?? "dark";
		try {
			await setTheme(original === "light" ? "dark" : "light");
			expect(todoRows(mode)).toEqual(before);
		} finally {
			await setTheme(original);
		}
	});

	it("expands and collapses the complete todo HUD through /todo", async () => {
		const tasks: Record<string, TodoStatus> = {};
		for (let i = 1; i <= 8; i++) tasks[`Task ${i}`] = i === 1 ? "in_progress" : "pending";
		mode.setTodos(todos("Implementation", tasks));

		await mode.handleTodoCommand("expand");
		await mode.handleTodoCommand("expand");
		expect(render()).toContain("Task 8");
		expect(render()).not.toContain("more todo");

		await mode.handleTodoCommand("collapse");
		await mode.handleTodoCommand("collapse");
		expect(render()).not.toContain("Task 8");
		expect(render()).toContain("3 more todos");
	});

	describe("collapsed panel row budget", () => {
		const stages: TodoPhase[] = [
			{
				name: "Build",
				tasks: [
					{ content: "done one", status: "completed" },
					{ content: "build a", status: "in_progress" },
					...Array.from({ length: 6 }, (_, index): TodoItem => ({
						content: `build p${index}`,
						status: "pending",
					})),
				],
			},
			{
				name: "Ship",
				tasks: [
					{ content: "ship blocked", status: "blocked" },
					{ content: "ship pending", status: "pending" },
				],
			},
		];

		it("lists open rows from every stage when the panel has room", async () => {
			await setTerminalRows(40);
			mode.setTodos(stages);
			const text = render();
			for (const content of ["build a", "build p5", "ship blocked", "ship pending"]) expect(text).toContain(content);
			expect(text).not.toContain("more todo");
		});

		it("never draws a closed row while any open row exists, even with spare room", async () => {
			await setTerminalRows(40);
			mode.setTodos(stages);
			expect(render()).not.toContain("done one");
		});

		it("prioritises in-progress then blocked work and counts the hidden remainder exactly", async () => {
			await setTerminalRows(21);
			mode.setTodos(stages);
			const text = render();
			const open = 9; // 7 open in Build + 2 in Ship; the completed task is never drawn
			const shown = stages
				.flatMap(stage => stage.tasks)
				.filter(task => task.status !== "completed" && text.includes(task.content));
			expect(text).toContain("build a");
			expect(text).toContain("ship blocked");
			expect(text).not.toContain("build p5");
			expect(text).toContain(`${open - shown.length} more todos · /todo expand`);
		});
	});

	describe("compact todo for small terminal height (< 18 rows)", () => {
		beforeEach(() => harness.term.start());

		it("switches between the tree HUD and a right-aligned status line (a done summary once finished) on resize", async () => {
			mode.setTodos(
				todos("Phase 1", { Setup: "completed", "Create API endpoints": "in_progress", Tests: "pending" }),
			);
			expect(todoRows(mode, 100).length).toBeGreaterThan(0);
			expect(statusLine(mode)).toBe("");

			await setTerminalRows(15);
			expect(todoRows(mode, 100)).toHaveLength(0);
			const line = statusLine(mode);
			expect(line).toContain("TODO 1/3");
			expect(line.trimEnd()).toEndWith("Create API endpoints");
			expect(line).toStartWith(" ");
			mode.setTodos(todos("Tasks", { "Task 1": "completed", "Task 2": "completed" }));
			expect(statusLine(mode)).toContain("TODO 2/2");
			expect(statusLine(mode)).toContain("done");

			await setTerminalRows(24);
			expect(todoRows(mode, 100).length).toBeGreaterThan(0);
			expect(statusLine(mode)).toBe("");
		});

		it("places compact todo on the right side of the active loader / intent spinner", async () => {
			await setTerminalRows(14);
			mode.setTodos(todos("Tasks", { "Inspect server": "in_progress", "Deploy fix": "pending" }));
			mode.ensureWorkingRow();
			mode.setWorkingMessage("Reading src/index.ts (esc to interrupt)");

			expect(todoRows(mode)).toHaveLength(0);
			const line = statusLine(mode, 120);
			expect(line).toContain("Inspect server");
			expect(line.indexOf("Reading src/index.ts")).toBeGreaterThanOrEqual(0);
			expect(line.indexOf("Reading src/index.ts")).toBeLessThan(line.indexOf("TODO 0/2"));
		});
	});
});
