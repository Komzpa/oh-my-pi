import { afterAll, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	archiveTodoPhases,
	formatTodoView,
	getLatestTodoPhasesFromEntries,
	markdownToPhases,
	nextActionableTask,
	phasesToMarkdown,
	resolveTodoMarkdownPath,
	TodoTool,
	forecastTodoLivePlan,
} from "@oh-my-pi/pi-coding-agent/tools";
import { forecastTodoPlan } from "@oh-my-pi/pi-coding-agent/tools/todo-schedule";

import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	sessionContextEntryMetadata,
	type SessionContextEntryMetadata,
} from "@oh-my-pi/pi-coding-agent/session/branch-selection";
import {
	selectCollapsedTodos,
	TODO_STRIKE_FRAME_MS,
	TODO_STRIKE_HOLD_FRAMES,
	TODO_STRIKE_TOTAL_FRAMES,
	type TodoItem,
	type TodoPhase,
	type TodoStatus,
	type TodoToolDetails,
	todoMatchesAnyDescription,
} from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ToolBlock, ToolCall, type ToolCallResult } from "../../src/ui/transcript/tool-block";
import { toolCall } from "../helpers/tool-text";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

type TodoResult = AgentToolResult<TodoToolDetails>;

function setup(initial: TodoPhase[] = []) {
	let phases = initial;
	const session: ToolSession = {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		getTodoPhases: () => phases,
		setTodoPhases: next => {
			phases = next;
		},
	};
	const tool = new TodoTool(session);
	const run = (args: Record<string, unknown>) => tool.execute("call", args as never);
	return { session, tool, run };
}

const createSession = (initial: TodoPhase[] = []): ToolSession => setup(initial).session;

/** A tool whose list was initialized from `{ phase: items }`. */
async function init(list: Record<string, string[]>) {
	const ctx = setup();
	await ctx.run({ op: "init", list: Object.entries(list).map(([phase, items]) => ({ phase, items })) });
	return ctx;
}

const text = (result: TodoResult) => result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
const statuses = (result: TodoResult) => result.details?.phases.flatMap(phase => phase.tasks.map(task => task.status));
const layout = (phases: TodoPhase[] | undefined) =>
	phases?.map(phase => [phase.name, phase.tasks.map(task => task.content)]);
const pending = (content: string): TodoItem => ({ content, status: "pending" });

const DARK = loadThemeSync("dark");

/** A todo call's transcript card on a 120-column terminal (clock at 0; `tick` advances the strike). */
function todoCard(call: ToolCall): TestTerminal {
	return createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns: 120, rows: 80, theme: DARK, now: 0 });
}

function rows(call: ToolCall): string {
	const term = todoCard(call);
	try {
		return term.rows().join("\n");
	} finally {
		term.dispose();
	}
}

/** The card's rows (escapes kept) for a result, `args` the call's (undefined: a rebuilt transcript without them). */
const resultRows = (result: ToolCallResult, expanded: boolean, args?: unknown) =>
	rows(toolCall({ name: "todo", args, result, expanded }));
/** The card's rows (escapes kept) while the call's args still stream. */
const callRows = (args: unknown) => rows(new ToolCall({ id: "call-1", name: "todo", args }));

function closedArchiveFixture(now: number, rowCount = 400): TodoPhase[] {
	return Array.from({ length: 8 }, (_, phaseIndex) => ({
		name: phaseIndex === 7 ? "Open phase" : `Closed phase ${phaseIndex + 1}`,
		tasks: Array.from({ length: rowCount / 8 }, (_, taskIndex) => {
			const index = phaseIndex * (rowCount / 8) + taskIndex;
			const content = `Closed task ${String(index + 1).padStart(3, "0")}`;
			return {
				content,
				status: index === rowCount - 1 ? ("in_progress" as const) : ("completed" as const),
				schedule: {
					finishedAt: now - 10 * 60_000 - (rowCount - index),
					dependencies: index === rowCount - 1 ? ["Closed task 001"] : [],
					estimate: {
						optimisticSeconds: 60,
						likelySeconds: 180,
						pessimisticSeconds: 420,
						confidence: "high" as const,
						basis: `fixture estimate ${index}`,
						updatedAt: now - 20 * 60_000,
					},
					executor: {
						workerId: `fixture-worker-${index}`,
						startedAt: now - 30 * 60_000,
						finishedAt: now - 10 * 60_000 - (rowCount - index),
						outcome: "completed" as const,
					},
				},
			};
		}),
	}));
}

describe("todo archive policy", () => {
	const now = Date.parse("2026-09-25T08:00:00.000Z");

	it("compacts 50 closed rows, keeping the recent tail and an open row's prerequisite", () => {
		const phases = closedArchiveFixture(now);
		const compacted = archiveTodoPhases(phases, now);
		const live = compacted.phases.flatMap(phase => phase.tasks);
		expect(live).toHaveLength(12);
		expect(live.some(task => task.content === "Closed task 001")).toBe(true);
		expect(compacted.archivedPhases.flatMap(phase => phase.tasks)).toHaveLength(388);
	});

	it("leaves 49 closed rows intact and compacts at 50 even with old timestamps", () => {
		const phases = closedArchiveFixture(now, 400);
		const small = [{ name: "49", tasks: phases.flatMap(phase => phase.tasks).slice(0, 49) }];
		expect(archiveTodoPhases(small, now)).toEqual({ phases: small, archivedPhases: [] });
		small[0]!.tasks.push(phases[0]!.tasks[49]!);
		expect(archiveTodoPhases(small, now).archivedPhases.flatMap(phase => phase.tasks)).toHaveLength(40);
	});

	it("archives only on successful mutations and recovers rows in explicit archive view", async () => {
		setSystemTime(new Date(now));
		try {
			const session = createSession(closedArchiveFixture(now));
			const writes = vi.spyOn(session, "setTodoPhases");
			const entries: SessionEntry[] = [
				{
					type: "custom",
					customType: "user_todo_edit",
					data: { phases: closedArchiveFixture(now) },
					id: "initial",
					parentId: null,
					timestamp: new Date(now).toISOString(),
				} as SessionEntry,
			];
			Object.assign(session, {
				sessionManager: {
					getBranch: () => entries,
					getBranchMatching: (predicate: (metadata: SessionContextEntryMetadata) => boolean) =>
						entries.filter(entry => predicate(sessionContextEntryMetadata(entry))),
					getLeafId: () => entries.at(-1)?.id ?? null,
				},
			});
			const tool = new TodoTool(session);
			const defaultView = await tool.execute("view-before", { op: "view" });
			expect(writes).not.toHaveBeenCalled();
			expect(defaultView.details?.phases).toHaveLength(8);
			expect(defaultView.details?.archivedPhases).toBeUndefined();
			const failed = await tool.execute("failed", { op: "done", task: "No such task" });
			expect(failed.isError).toBe(true);
			expect(writes).not.toHaveBeenCalled();
			expect(failed.details?.edit).toBeUndefined();

			const updated = await tool.execute("archive", { op: "done", task: "Closed task 400" });
			expect(writes).toHaveBeenCalledTimes(1);
			expect(updated.details?.edit).toMatchObject({ v: 1, kind: "archive", at: now, operation: { kind: "op" } });
			expect(updated.details?.archiveSummary).toEqual({ count: 390, done: 390, dropped: 0, fromAt: now, toAt: now });
			expect(updated.details?.archivedPhases).toBeUndefined();
			expect(updated.details?.phases.flatMap(phase => phase.tasks)).toHaveLength(10);
			const archivedEdit = updated.details?.edit;
			if (!archivedEdit || archivedEdit.kind !== "archive") throw new Error("Expected archive event");
			entries.push({
				type: "custom",
				customType: "user_todo_edit",
				data: { edit: archivedEdit },
				id: "archived",
				parentId: null,
				timestamp: new Date(now).toISOString(),
			} as SessionEntry);
			const scheduled = await tool.execute("schedule-archived-prerequisite", {
				op: "schedule",
				updates: [{ task: "Closed task 400", dependencies: ["Closed task 001"], owner: "resumed-owner" }],
			});
			expect(scheduled.isError).not.toBe(true);
			entries.push({
				type: "custom",
				customType: "user_todo_edit",
				data: { edit: scheduled.details?.edit },
				id: "scheduled",
				parentId: "archived",
				timestamp: new Date(now).toISOString(),
			} as SessionEntry);
			const restored = getLatestTodoPhasesFromEntries(entries).flatMap(phase => phase.tasks);
			expect(restored.find(task => task.content === "Closed task 400")?.schedule?.owner).toBe("resumed-owner");
			expect(restored.find(task => task.content === "Closed task 400")?.schedule?.dependencies).toEqual([
				"Closed task 001",
			]);
			expect(restored.some(task => task.content === "Closed task 001")).toBe(false);
			expect(
				scheduled.details?.phases.flatMap(phase => phase.tasks).some(task => task.content === "Closed task 001"),
			).toBe(false);
			const missing = await tool.execute("schedule-missing-prerequisite", {
				op: "schedule",
				updates: [{ task: "Closed task 400", dependencies: ["Never existed"] }],
			});
			expect(missing.isError).toBe(true);
			const ordinary = await tool.execute("ordinary", { op: "view" });
			expect(ordinary.details?.archiveSummary?.count).toBe(390);
			expect(ordinary.details?.archivedPhases).toBeUndefined();
			const archiveView = await tool.execute("explicit", { op: "view", archive: true });
			expect(archiveView.details?.archivedPhases?.flatMap(phase => phase.tasks)).toHaveLength(390);
			expect(archiveView.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("Closed task 001"),
			});
			expect(writes).toHaveBeenCalledTimes(2);
			// The runtime lead could see an archived row in this view but could not reopen it (2026-10-28).
			const reopened = await tool.execute("reopen-archived", { op: "start", task: "Closed task 001" });
			expect(reopened.isError).not.toBe(true);
			expect(
				reopened.details?.phases.flatMap(phase => phase.tasks).find(task => task.content === "Closed task 001")
					?.status,
			).toBe("in_progress");
			entries.push({
				type: "custom",
				customType: "user_todo_edit",
				data: { edit: reopened.details?.edit },
				id: "reopened",
				parentId: "scheduled",
				timestamp: new Date(now).toISOString(),
			} as SessionEntry);
			const replayed = getLatestTodoPhasesFromEntries(entries).flatMap(phase => phase.tasks);
			expect(replayed.find(task => task.content === "Closed task 001")?.status).toBe("in_progress");
		} finally {
			setSystemTime();
			vi.restoreAllMocks();
		}
	});
});

describe("resolveTodoMarkdownPath", () => {
	const cwd = path.resolve("tmp", "todo-workspace");

	it.each([
		["", "TODO.md"],
		['"my todos.md"', "my todos.md"],
	])("resolves %j under cwd", (input, file) => {
		expect(resolveTodoMarkdownPath(input, cwd)).toBe(path.join(cwd, file));
	});

	it("rejects internal URL schemes", () => {
		expect(() => resolveTodoMarkdownPath("agent://todo", cwd)).toThrow("internal scheme");
	});
});

describe("nextActionableTask", () => {
	it.each([
		["prefers in-progress across phases", "pending", "in_progress", "second"],
		["falls back to the first pending task", "completed", "pending", "second"],
		["picks the first pending task in order", "pending", "pending", "first"],
	] as const)("%s", (_label, first, second, expected) => {
		const phases: TodoPhase[] = [
			{ name: "A", tasks: [{ content: "first", status: first }] },
			{ name: "B", tasks: [{ content: "second", status: second }] },
		];
		expect(nextActionableTask(phases)?.content).toBe(expected);
	});
});

describe("markdownToPhases (/todo edit)", () => {
	it("rejects the retired [!] checklist marker", () => {
		const { phases, errors } = markdownToPhases("# Work\n- [!] a\n- [ ] b\n");
		expect(errors).toEqual(['Line 2: unknown status marker "[!]" (use [ ], [x], [/], [-])']);
		expect(phases[0]?.tasks.map(task => task.content)).toEqual(["b"]);
	});

	it("parses checklist items with backslash-escaped brackets (#9188)", () => {
		const { phases, errors } = markdownToPhases("# Todos\n* \\[x] first\n- \\[ \\] second\n  \n  + \\[/\\] third");
		expect(errors).toEqual([]);
		expect(phases[0]?.tasks).toEqual([
			{ content: "first", status: "completed" },
			{ content: "second", status: "pending" },
			{ content: "third", status: "in_progress" },
		]);
	});
});
describe("TodoTool operations", () => {
	function heavyTodoPlan(rowCount: number): TodoPhase[] {
		return [
			{
				name: "Sunbim 316-row fixture",
				tasks: Array.from({ length: rowCount }, (_, index) => {
					const content = `Task ${String(index + 1).padStart(3, "0")} with retained schedule history`;
					return {
						content,
						status: index === rowCount - 1 ? ("in_progress" as const) : ("completed" as const),
						schedule: {
							startedAt: 1_790_217_022_691 + index,
							// Unknown task finish times intentionally isolate compact persistence from archive trimming.
							finishedAt: undefined,
							dependencies:
								index === 0 ? [] : [`Task ${String(index).padStart(3, "0")} with retained schedule history`],
							owner: "Main",
							resources: ["native-todo", `lane-${index % 9}`],
							reestimateCount: 0,
							estimateRevision: 1,
							estimate: {
								optimisticSeconds: 60,
								likelySeconds: 180,
								pessimisticSeconds: 420,
								confidence: "high" as const,
								basis: "Large-plan regression basis retaining enough text to model Sunbim schedule history without depending on a private session fixture.",
								updatedAt: 1_790_217_111_019 + index,
							},
							progress: {
								at: 1_790_217_111_019 + index,
								evidence:
									"Large-plan regression evidence retaining enough text to model repeated progress history.",
							},
							executor: {
								workerId: `worker-${index}`,
								agentProfile: "task",
								resolvedModel: "openrouter/free",
								thinkingLevel: "low",
								startedAt: 1_790_217_111_019 + index,
								finishedAt: index === rowCount - 1 ? undefined : 1_790_217_192_187 + index,
								outcome: index === rowCount - 1 ? undefined : ("completed" as const),
							},
						},
					};
				}),
			},
		];
	}

	it("persists a one-row update compactly for a 316-row plan while retaining live details", async () => {
		const phases = heavyTodoPlan(316);
		const tool = new TodoTool(createSession(phases));

		const result = await tool.execute("large-update", {
			op: "schedule",
			updates: [
				{
					task: "Task 316 with retained schedule history",
					evidence: "One-row update for compact persistence budget",
				},
			],
		});

		expect(result.isError).toBeUndefined();
		expect(result.details?.phases[0]?.tasks).toHaveLength(316);
		expect(result.details?.forecast?.rows).toHaveLength(316);
		const persistedBytes = new TextEncoder().encode(JSON.stringify(result.details)).length;
		expect(persistedBytes).toBeLessThan(20_000);
		expect(JSON.stringify(result.details)).not.toContain("Large-plan regression basis");
	});

	it("replays a compact persisted todo edit after an old full-snapshot entry", async () => {
		const phases = heavyTodoPlan(3);
		const tool = new TodoTool(createSession(phases));
		const result = await tool.execute("compact-update", {
			op: "schedule",
			updates: [
				{
					task: "Task 003 with retained schedule history",
					evidence: "Replay compact edit evidence",
				},
			],
		});

		const persistedDetails = JSON.parse(JSON.stringify(result.details));
		const entries = [
			{
				type: "custom",
				customType: "user_todo_edit",
				data: { phases },
				id: "base",
				parentId: null,
				timestamp: "2026-09-25T11:00:00.000Z",
			},
			{
				type: "message",
				id: "compact",
				parentId: "base",
				timestamp: "2026-09-25T11:00:01.000Z",
				message: {
					role: "toolResult",
					toolCallId: "compact-update",
					toolName: "todo",
					content: result.content,
					details: persistedDetails,
					isError: false,
					timestamp: 1_790_217_112_000,
				},
			},
		] as SessionEntry[];

		const restored = getLatestTodoPhasesFromEntries(entries);
		expect(restored[0]?.tasks[2]?.schedule?.progress?.evidence).toBe("Replay compact edit evidence");
		expect(restored[0]?.tasks[2]?.schedule?.progress?.at).toBe(result.details?.edit?.at);
	});

	it("jumps to a specific task out of order", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", {
			op: "init",
			list: [{ phase: "Phase A", items: ["first", "second", "third"] }],
		});
		await tool.execute("plan", {
			op: "schedule",
			updates: ["first", "second", "third"].map((task, index) => ({
				task,
				dependencies: [],
				estimate: {
					optimisticSeconds: 10 + index,
					likelySeconds: 20 + index,
					pessimisticSeconds: 40 + index,
					confidence: "high",
					basis: "Bounded task transition fixture",
				},
			})),
		});
		const result = await tool.execute("call-2", { op: "start", task: "third" });

		const tasks = result.details?.phases[0]?.tasks ?? [];
		expect(tasks.map(task => task.status)).toEqual(["in_progress", "pending", "in_progress"]);
		expect(result.details?.op).toBe("start");
	});

	it("auto-starts the first task and promotes the next on done", async () => {
		const { run } = setup();
		const initial = await run({ op: "init", list: [{ phase: "Execution", items: ["status", "diagnostics"] }] });
		expect(statuses(initial)).toEqual(["in_progress", "pending"]);
		expect(text(initial)).toContain("Remaining items (2):");
		expect(text(initial)).toContain("status [in_progress] (Execution)");
		expect(text(initial)).toContain("diagnostics [pending] (Execution)");

		const done = await run({ op: "done", task: "status" });
		expect(statuses(done)).toEqual(["completed", "in_progress"]);
		expect(done.details?.completedTasks).toEqual([{ phase: "Execution", content: "status" }]);
		expect(text(done)).toContain("status (Execution) [in_progress → completed]");
		expect(text(done)).toContain("Next: diagnostics [in_progress]");
		expect(text(await run({ op: "done", task: "diagnostics" }))).toContain("Next: none; all tasks are closed.");
	});

	it.each([
		["flat items", { op: "init", items: [{ phase: "Investigate", items: ["find usage"] }, "write issue"] }],
		[
			"nested list items",
			{ op: "init", list: [{ phase: "Investigate", items: [{ task: "find usage" }, "write issue"] }] },
		],
	])("rejects non-string init task entries in %s", async (_label, args) => {
		const { session, tool } = setup();
		const params = validateToolArguments(tool, { type: "toolCall", id: "call-1", name: "todo", arguments: args });
		const result = await tool.execute("call-1", tool.parameters.assert(params));
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("must be plain strings");
		expect(session.getTodoPhases?.()).toEqual([]);
	});

	it("keeps other in_progress tasks when starting another", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", {
			op: "init",
			list: [
				{ phase: "A", items: ["a1", "a2"] },
				{ phase: "B", items: ["b1"] },
			],
		});
		await tool.execute("plan", {
			op: "schedule",
			updates: ["a1", "a2", "b1"].map((task, index) => ({
				task,
				dependencies: [],
				estimate: {
					optimisticSeconds: 10 + index,
					likelySeconds: 20 + index,
					pessimisticSeconds: 40 + index,
					confidence: "high",
					basis: "Bounded task transition fixture",
				},
			})),
		});

		const result = await tool.execute("call-2", { op: "start", task: "b1" });

		const allTasks = result.details?.phases.flatMap(phase => phase.tasks) ?? [];
		expect(allTasks.map(task => task.status)).toEqual(["in_progress", "pending", "in_progress"]);
	});
	it("applies done and rm to every task in an array across phases", async () => {
		const { run } = await init({ A: ["a1", "a2"], B: ["b1", "b2"] });
		const done = await run({ op: "done", task: ["a1", "b1"] });
		expect(done.isError).toBeUndefined();
		expect(done.details?.completedTasks).toEqual([
			{ phase: "A", content: "a1" },
			{ phase: "B", content: "b1" },
		]);
		expect(statuses(done)).toEqual(["completed", "in_progress", "completed", "pending"]);

		const removed = await run({ op: "rm", task: ["a2", "b2"] });
		expect(layout(removed.details?.phases)).toEqual([
			["A", ["a1"]],
			["B", ["b1"]],
		]);
	});

	it("splits a flattened task string like a path list, preferring verbatim content", async () => {
		const { run } = await init({ A: ["Fix foo, bar", "a1", "a2", "a3"] });
		expect(statuses(await run({ op: "done", task: "Fix foo, bar" }))).toEqual([
			"completed",
			"in_progress",
			"pending",
			"pending",
		]);
		expect(text(await run({ op: "done", task: "a2; nope" }))).toContain('Errors: Task "nope" not found');
		expect(statuses(await run({ op: "done", task: " a1  a2 " }))).toEqual([
			"completed",
			"completed",
			"completed",
			"in_progress",
		]);
		expect(statuses(await run({ op: "drop", task: '"a3",' }))).toEqual([
			"completed",
			"completed",
			"completed",
			"abandoned",
		]);
	});

	it("rejects a task array with a missing entry, or more than one task to start, without changing state", async () => {
		const { run } = await init({ A: ["a1", "a2", "a3"] });
		const before: TodoStatus[] = ["in_progress", "pending", "pending"];
		const missing = await run({ op: "done", task: ["a2", "nope"] });
		expect(missing.isError).toBe(true);
		expect(text(missing)).toContain('Task "nope" not found');
		expect(statuses(missing)).toEqual(before);

		const start = await run({ op: "start", task: ["a2", "a3"] });
		expect(start.isError).toBe(true);
		expect(statuses(start)).toEqual(before);
	});

	it("answers a numeric index miss with the label format and a capped list of open tasks", async () => {
		const { run } = await init({ A: ["a1", "a2", "a3", "a4", "a5", "a6", "a7"] });
		await run({ op: "done", task: "a1" });
		const miss = await run({ op: "done", task: "1" });
		expect(miss.isError).toBe(true);
		expect(text(miss)).toContain(
			'Task "1" not found; Tasks are referenced by their exact text, not by index or ID (task-1). Open tasks: "a2", "a3", "a4", "a5", "a6" (+1 more; use view)',
		);
	});

	it("appends to the active phase unless an explicit phase overrides it", async () => {
		const { session, run } = await init({ A: ["a1", "a2"], B: ["b1"] });
		const first = await run({ op: "append", items: ["a3"] });
		expect(first.isError).toBeUndefined();
		expect(layout(first.details?.phases)).toEqual([
			["A", ["a1", "a2", "a3"]],
			["B", ["b1"]],
		]);

		// Seed the active-phase precondition; start admission is covered separately.
		session.setTodoPhases?.([
			{ name: "A", tasks: ["a1", "a2", "a3"].map(content => ({ content, status: "pending" })) },
			{ name: "B", tasks: [{ content: "b1", status: "in_progress" }] },
		]);
		const second = await run({ op: "append", items: ["b2"] });
		expect(second.isError).toBeUndefined();
		expect(second.details?.phases[1]?.tasks).toMatchObject([
			{ content: "b1", status: "in_progress" },
			{ content: "b2", status: "pending" },
		]);

		await run({ op: "append", phase: "A", items: ["a4"] });
		expect(layout(session.getTodoPhases?.())).toEqual([
			["A", ["a1", "a2", "a3", "a4"]],
			["B", ["b1", "b2"]],
		]);
	});

	it("treats an empty phase on append like an omitted one", async () => {
		const { run } = await init({ A: ["a1"], B: ["b1"] });
		await run({ op: "start", task: "b1" });
		const result = await run({ op: "append", phase: "", items: ["b2"] });
		expect(result.isError).toBeUndefined();
		expect(layout(result.details?.phases)).toEqual([
			["A", ["a1"]],
			["B", ["b1", "b2"]],
		]);
	});

	it("uses the first pending phase when no task is active, skipping blocked tasks", async () => {
		const { run } = setup([
			{ name: "Waiting", tasks: [{ content: "wait", status: "blocked", blocker: "approval" }] },
			{ name: "Next", tasks: [pending("next")] },
			{ name: "Later", tasks: [pending("later")] },
		]);
		const result = await run({ op: "append", items: ["new"] });
		expect(result.isError).toBeUndefined();
		expect(result.details?.phases).toMatchObject([
			{ name: "Waiting", tasks: [{ content: "wait", status: "blocked", blocker: "approval" }] },
			{ name: "Next", tasks: [{ content: "next", status: "in_progress" }, pending("new")] },
			{ name: "Later", tasks: [pending("later")] },
		]);
	});

	it("appends to the last phase after completion without reopening completed work", async () => {
		// Append consumes completed state; completion admission is covered separately.
		const { run } = setup([
			{ name: "A", tasks: [{ content: "a1", status: "completed" }] },
			{ name: "B", tasks: [{ content: "b1", status: "completed" }] },
		]);
		const result = await run({ op: "append", items: ["b2"] });
		expect(result.isError).toBeUndefined();
		expect(result.details?.phases).toMatchObject([
			{ name: "A", tasks: [{ content: "a1", status: "completed" }] },
			{
				name: "B",
				tasks: [
					{ content: "b1", status: "completed" },
					{ content: "b2", status: "in_progress" },
				],
			},
		]);
	});

	it("creates a phase for an empty list that subsequent phaseless appends reuse", async () => {
		const session = createSession();
		const tool = new TodoTool(session);
		const first = await tool.execute("first", { op: "append", items: ["first"] });
		expect(first.isError).toBeUndefined();
		const second = await tool.execute("second", { op: "append", items: ["second"] });
		expect(second.isError).toBeUndefined();
		expect(session.getTodoPhases?.()).toMatchObject([
			{
				name: "Tasks",
				tasks: [
					{ content: "first", status: "in_progress" },
					{ content: "second", status: "pending" },
				],
			},
		]);
	});

	it("keeps 61-row schedule acknowledgments concise while init, view, and details remain complete", async () => {
		const items = Array.from({ length: 61 }, (_, index) => `Task ${String(index + 1).padStart(2, "0")}`);
		const tool = new TodoTool(createSession());
		const initialized = await tool.execute("call-1", {
			op: "init",
			list: [{ phase: "Work", items }],
		});
		const initText = initialized.content.find(part => part.type === "text");
		if (initText?.type !== "text") throw new Error("Expected text summary from todo init");
		expect(initText.text).toContain("Task 25");
		expect(initText.text).toContain("Task 61");

		const scheduled = await tool.execute("call-2", {
			op: "schedule",
			updates: [
				{
					task: "Task 25",
					owner: "Worker-25",
					resources: ["release-lock"],
					dependencies: [],
					estimate: {
						optimisticSeconds: 60,
						likelySeconds: 90,
						pessimisticSeconds: 150,
						confidence: "medium",
						basis: "61-row protocol regression",
					},
				},
			],
		});
		const mutationText = scheduled.content.find(part => part.type === "text");
		if (mutationText?.type !== "text") throw new Error("Expected text summary from todo schedule");
		expect(mutationText.text).toContain("schedule: 1 row(s) changed.");
		expect(mutationText.text).toContain("Task 25 (Work)");
		expect(mutationText.text).not.toContain("Task 24");
		expect(mutationText.text).not.toContain("Task 61");
		expect(scheduled.details?.phases[0]?.tasks.map(task => task.content)).toEqual(items);
		expect(scheduled.details?.phases[0]?.tasks[24]?.schedule?.dependencies).toEqual([]);

		const view = await tool.execute("call-3", { op: "view" });
		const viewText = view.content.find(part => part.type === "text");
		if (viewText?.type !== "text") throw new Error("Expected text summary from todo view");
		for (const row of ["Task 01", "Task 25", "Task 61"]) expect(viewText.text).toContain(row);
		expect(new TextEncoder().encode(mutationText.text).length * 3).toBeLessThan(
			new TextEncoder().encode(viewText.text).length,
		);
	});

	it("view lists open rows with their critical mark and counts closed rows unless a phase is named", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", {
			op: "init",
			list: [
				{ phase: "Done", items: ["old one", "old two"] },
				{ phase: "Work", items: ["build", "ship", "side note"] },
			],
		});
		await tool.execute("call-2", { op: "done", items: ["old one", "old two"] });
		const estimate = (likelySeconds: number) => ({
			optimisticSeconds: likelySeconds / 2,
			likelySeconds,
			pessimisticSeconds: likelySeconds * 2,
			confidence: "medium" as const,
			basis: "view fixture",
		});
		await tool.execute("call-3", {
			op: "schedule",
			updates: [
				{ task: "build", dependencies: [], resources: ["build"], estimate: estimate(600) },
				{ task: "ship", dependencies: ["build"], resources: ["ship"], estimate: estimate(600) },
				{ task: "side note", dependencies: [], resources: ["note"], estimate: estimate(60) },
			],
		});
		const text = async (params: Parameters<TodoTool["execute"]>[1]) => {
			const part = (await tool.execute("call-v", params)).content.find(item => item.type === "text");
			if (part?.type !== "text") throw new Error("Expected text summary from todo view");
			return part.text;
		};
		const view = await text({ op: "view" });
		expect(view).toContain("Remaining items (3, 2 critical):");
		expect(view).toContain("ship [pending] (Work) critical");
		expect(view).toContain("side note [pending] (Work)\n");
		expect(view).toContain("  Done: 2/2 closed");
		expect(view).not.toContain("old one");
		// Naming a phase lists it whole, closed rows included.
		const done = await text({ op: "view", phase: "Done" });
		expect(done).toContain("[X] old one");
		expect(done).toContain("  Work: 0/3 closed");
	});

	it("view of an exact task returns its complete history without changing the plan", async () => {
		const attempt = {
			attemptId: "one",
			workerName: "worker",
			resolvedModel: "model",
			effort: "low",
			startedAt: 1,
			finishedAt: 2,
			durationMs: 1,
			terminalStatus: "failed" as const,
			deliverablePaths: ["output.md"],
			rejectionReason: "full evidence",
		};
		const phases: TodoPhase[] = [
			{
				name: "Work",
				tasks: [
					{ content: "repair", status: "pending", schedule: { attemptHistory: [attempt] } },
					{
						content: "neighbor",
						status: "pending",
						schedule: { attemptHistory: [{ ...attempt, attemptId: "neighbor" }] },
					},
				],
			},
		];
		const tool = new TodoTool(createSession(phases));
		const result = await tool.execute("view-history", { op: "view", task: "repair" });
		const text = result.content.find(part => part.type === "text");
		expect(text?.type === "text" && text.text).toContain("full evidence");
		expect(text?.type === "text" && text.text).not.toContain("neighbor");
		expect(phases[0].tasks[0].schedule?.attemptHistory).toEqual([attempt]);
		const missing = await tool.execute("view-missing", { op: "view", task: "missing" });
		expect(missing.content[0]).toEqual({ type: "text", text: 'Task not found: "missing"' });
	});

	it("shows open rows with finished worker results as needing lead review", async () => {
		const now = Date.parse("2026-09-25T08:00:00.000Z");
		const phases: TodoPhase[] = [
			{
				name: "Work",
				tasks: [
					{
						content: "Read preflight result",
						status: "in_progress",
						schedule: {
							owner: "Worker-1",
							executor: {
								workerId: "Worker-1",
								agentProfile: "task",
								startedAt: now - 10_000,
								finishedAt: now - 1_000,
								outcome: "completed",
							},
						},
					},
				],
			},
		];
		const tool = new TodoTool(createSession(phases));

		const summary = await tool.execute("call-1", { op: "view" });
		const summaryText = summary.content.find(part => part.type === "text");
		if (summaryText?.type !== "text") throw new Error("Expected text summary from todo view");
		expect(summaryText.text).toContain("Read preflight result [result arrived: review] (Work)");

		const view = formatTodoView(phases, { now });
		expect(view).toContain("Read preflight result · result arrived: review · owner Worker-1");
		expect(summary.details?.phases[0]?.tasks[0]?.status).toBe("in_progress");
	});

	it("blocks a task (excluded from remaining, counted distinctly) and unblocks it", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a", "b"] }] });

		const blocked = await tool.execute("call-2", { op: "block", task: "b", reason: "waiting on sign-off" });
		const bTask = blocked.details?.phases[0]?.tasks.find(task => task.content === "b");
		expect(bTask?.status).toBe("blocked");
		expect(bTask?.blocker).toBe("waiting on sign-off");
		const summary = blocked.content.find(part => part.type === "text");
		if (summary?.type !== "text") throw new Error("Expected text summary from todo");
		// `a` stays the only open item; `b` leaves the remaining/open set but is surfaced as blocked.
		expect(summary.text).toContain("Overall: 0/2 closed, 1 open, 1 blocked.");
		expect(summary.text).toContain('blocker="waiting on sign-off"');
		expect(summary.text).toContain("Blocked gate: 1 row(s) are not dispatchable");

		const unblocked = await tool.execute("call-3", { op: "unblock", task: "b" });
		const bAfter = unblocked.details?.phases[0]?.tasks.find(task => task.content === "b");
		expect(bAfter?.status).toBe("pending");
		expect(bAfter?.blocker).toBeUndefined();
	});

	it("rejects missing task reasons and blank phase reasons without mutating any status", async () => {
		const tool = new TodoTool(createSession());
		const initialized = await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a", "b"] }] });
		const before = initialized.details?.phases;

		const missingTaskReason = await tool.execute("call-2", { op: "block", task: "b" });
		expect(missingTaskReason.isError).toBe(true);
		expect(missingTaskReason.details?.phases).toEqual(before);

		const blankPhaseReason = await tool.execute("call-3", { op: "block", phase: "Work", reason: " \n\t " });
		expect(blankPhaseReason.isError).toBe(true);
		expect(blankPhaseReason.details?.phases).toEqual(before);
	});

	it("done touches only the named row, preserving unrelated completed and in-progress rows", async () => {
		// Legacy/multi-row in-progress state must survive an unrelated op: only
		// the named row flips to completed, and no focus promotion steals a row
		// while in-progress rows exist.
		const tool = new TodoTool(
			createSession([
				{
					name: "Work",
					tasks: [
						{ content: "finish this", status: "pending" },
						{ content: "already finished", status: "completed" },
						{ content: "first active row", status: "in_progress" },
						{ content: "second active row", status: "in_progress" },
					],
				},
			]),
		);

		const result = await tool.execute("call-1", { op: "done", task: "finish this" });
		expect(result.details?.phases[0]?.tasks.map(task => [task.content, task.status])).toEqual([
			["finish this", "completed"],
			["already finished", "completed"],
			["first active row", "in_progress"],
			["second active row", "in_progress"],
		]);
	});

	it("unblock preserves unrelated in-progress rows", async () => {
		const tool = new TodoTool(
			createSession([
				{
					name: "Work",
					tasks: [
						{ content: "unblock this", status: "blocked", blocker: "waiting" },
						{ content: "first active row", status: "in_progress" },
						{ content: "second active row", status: "in_progress" },
					],
				},
			]),
		);

		const result = await tool.execute("call-1", { op: "unblock", task: "unblock this" });
		expect(result.details?.phases[0]?.tasks.map(task => [task.content, task.status])).toEqual([
			["unblock this", "pending"],
			["first active row", "in_progress"],
			["second active row", "in_progress"],
		]);
	});

	it("does not auto-promote a blocked task to in_progress", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["only"] }] });

		const result = await tool.execute("call-2", { op: "block", task: "only", reason: "external approval required" });

		// `only` was in_progress; blocking it leaves no pending/in_progress, so normalization must not revive it.
		expect(result.details?.phases[0]?.tasks[0]?.status).toBe("blocked");
	});

	it("closes and drops a batch of named rows in one call and leaves the rest open", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a", "b", "c", "d", "e"] }] });
		await tool.execute("call-2", { op: "done", items: ["a", "b"] });
		const result = await tool.execute("call-3", { op: "drop", task: "c", items: ["d"] });
		const status = (content: string) =>
			result.details?.phases[0]?.tasks.find(task => task.content === content)?.status;
		expect([status("a"), status("b")]).toEqual(["completed", "completed"]);
		expect([status("c"), status("d")]).toEqual(["abandoned", "abandoned"]);
		// Neighbour: a row the batch did not name stays open.
		expect(status("e")).not.toBe("completed");
		expect(status("e")).not.toBe("abandoned");
	});
	it("dropping a prerequisite removes its dependency before the next schedule", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["prerequisite", "dependent"] }] });
		await tool.execute("call-2", {
			op: "schedule",
			updates: [
				{
					task: "prerequisite",
					dependencies: [],
					estimate: {
						optimisticSeconds: 10,
						likelySeconds: 20,
						pessimisticSeconds: 30,
						confidence: "high",
						basis: "fixture",
					},
				},
				{
					task: "dependent",
					dependencies: ["prerequisite"],
					estimate: {
						optimisticSeconds: 10,
						likelySeconds: 20,
						pessimisticSeconds: 30,
						confidence: "high",
						basis: "fixture",
					},
				},
			],
		});
		await tool.execute("call-3", { op: "drop", task: "prerequisite" });
		const view = await tool.execute("call-4", { op: "view" });
		expect(view.details?.phases[0]?.tasks.find(task => task.content === "dependent")?.schedule?.dependencies).toEqual(
			[],
		);
		const next = await tool.execute("call-5", {
			op: "schedule",
			updates: [
				{
					task: "dependent",
					dependencies: [],
					estimate: {
						optimisticSeconds: 10,
						likelySeconds: 20,
						pessimisticSeconds: 30,
						confidence: "high",
						basis: "fixture",
					},
				},
			],
		});
		expect(next.isError).not.toBe(true);
	});

	it("rejects a batch naming an unknown row", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a", "b"] }] });
		const outcome = await tool.execute("call-2", { op: "done", items: ["a", "missing"] }).then(
			result => ({ result, error: undefined as unknown }),
			error => ({ result: undefined, error }),
		);
		const text = outcome.error ? String(outcome.error) : JSON.stringify(outcome.result?.content);
		expect(text).toContain("missing");
		// Atomic: the known row in the rejected batch stays open.
		const view = await tool.execute("call-3", { op: "view" });
		expect(view.details?.phases[0]?.tasks.find(task => task.content === "a")?.status).not.toBe("completed");
	});

	it("an empty batch or a done/drop without a target changes nothing", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a", "b"] }] });
		const calls: Array<[string, Parameters<TodoTool["execute"]>[1]]> = [
			["call-2", { op: "done", items: [] }],
			["call-3", { op: "drop", items: [] }],
			["call-4", { op: "done" }],
			["call-5", { op: "drop" }],
		];
		for (const [id, args] of calls) {
			const outcome = await tool.execute(id, args).then(
				result => JSON.stringify(result.content),
				error => String(error),
			);
			expect(outcome).toMatch(/items is empty|needs a task, a phase, or items/);
		}
		const view = await tool.execute("call-6", { op: "view" });
		expect(view.details?.phases[0]?.tasks.map(task => task.status)).not.toContain("completed");
		expect(view.details?.phases[0]?.tasks.map(task => task.status)).not.toContain("abandoned");
		// Neighbour: a whole phase can still be closed by naming it.
		const phase = await tool.execute("call-7", { op: "done", phase: "Work" });
		expect(phase.details?.phases[0]?.tasks.every(task => task.status === "completed")).toBe(true);
	});

	it("blocking a phase leaves completed/abandoned tasks closed", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a", "b", "c"] }] });
		await tool.execute("call-2", { op: "done", task: "a" });
		await tool.execute("call-3", { op: "drop", task: "c" });

		const result = await tool.execute("call-4", { op: "block", phase: "Work", reason: "waiting on infra" });
		const tasks = result.details?.phases[0]?.tasks ?? [];
		const byContent = (content: string) => tasks.find(task => task.content === content);
		// Completed/abandoned work is untouched; only the open task becomes blocked.
		expect(byContent("a")?.status).toBe("completed");
		expect(byContent("c")?.status).toBe("abandoned");
		expect(byContent("b")?.status).toBe("blocked");
		expect(byContent("b")?.blocker).toBe("waiting on infra");
		// A completed task must never carry a blocker note.
		expect(byContent("a")?.blocker).toBeUndefined();
	});
	it("rejects an overlong normalized phase blocker without mutating any task", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a", "b", "c"] }] });
		const blocked = await tool.execute("call-2", {
			op: "block",
			task: "b",
			reason: "Awaiting approval from the user",
		});
		const before = blocked.details?.phases;

		const result = await tool.execute("call-3", {
			op: "block",
			phase: "Work",
			reason: `Awaiting approval from the user: ${"details ".repeat(24)}`,
		});

		expect(result.isError).toBe(true);
		expect(result.details?.phases).toEqual(before);
	});

	it("re-blocking requires a replacement reason and preserves the existing blocker on rejection", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a", "b"] }] });
		const first = await tool.execute("call-2", { op: "block", task: "b", reason: "waiting on review" });
		const blockedPhases = first.details?.phases;

		const missing = await tool.execute("call-3", { op: "block", task: "b" });
		expect(missing.isError).toBe(true);
		expect(missing.details?.phases).toEqual(blockedPhases);

		const blank = await tool.execute("call-4", { op: "block", task: "b", reason: " \n\t " });
		expect(blank.isError).toBe(true);
		expect(blank.details?.phases).toEqual(blockedPhases);

		const refined = await tool.execute("call-5", { op: "block", task: "b", reason: "waiting on user" });
		const bTask = refined.details?.phases[0]?.tasks.find(task => task.content === "b");
		expect(bTask?.status).toBe("blocked");
		expect(bTask?.blocker).toBe("waiting on user");
	});

	it("rejects a block with neither task nor phase target", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a", "b"] }] });

		const result = await tool.execute("call-2", { op: "block", reason: "oops" });
		expect(result.isError).toBe(true);
		const summary = result.content.find(part => part.type === "text");
		if (summary?.type !== "text") throw new Error("Expected text summary from todo");
		expect(summary.text).toContain("block requires a task or phase target");
		// Nothing was blocked — state is unchanged.
		const tasks = result.details?.phases[0]?.tasks ?? [];
		expect(tasks.every(task => task.status !== "blocked")).toBe(true);
	});

	it("rejects an unblock with neither task nor phase target", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a"] }] });
		await tool.execute("call-2", { op: "block", task: "a", reason: "x" });

		const result = await tool.execute("call-3", { op: "unblock" });
		expect(result.isError).toBe(true);
		const summary = result.content.find(part => part.type === "text");
		if (summary?.type !== "text") throw new Error("Expected text summary from todo");
		expect(summary.text).toContain("unblock requires a task or phase target");
		// The blocked task stays blocked — the targetless unblock was rejected.
		expect(result.details?.phases[0]?.tasks[0]?.status).toBe("blocked");
	});

	it("preserves blocked status across the markdown round-trip", () => {
		const phases: TodoPhase[] = [
			{
				name: "Work",
				tasks: [
					{ content: "a", status: "blocked", blocker: "x" },
					{ content: "b", status: "completed" },
				],
			},
		];
		const md = phasesToMarkdown(phases);
		expect(md).toContain("- [!] a");

		const { phases: parsed, errors } = markdownToPhases(md);
		expect(errors).toEqual([]);
		const parsedA = parsed[0]?.tasks.find(task => task.content === "a");
		expect(parsedA?.status).toBe("blocked");
		// The blocker reason must survive the round-trip, not just the status.
		expect(parsedA?.blocker).toBe("x");
	});

	it("normalizes a multi-line blocker reason so the markdown round-trip survives", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("call-1", { op: "init", list: [{ phase: "Work", items: ["a"] }] });
		// A blocker reason lifted from a multi-line external error or user question.
		const blocked = await tool.execute("call-2", {
			op: "block",
			task: "a",
			reason: "waiting on user:\nline two\n\tindented three",
		});
		const phases = blocked.details?.phases ?? [];
		const stored = phases[0]?.tasks.find(task => task.content === "a");
		// Normalized at the source: whitespace runs (incl. newlines) collapse to
		// single spaces, so every one-line consumer stays intact.
		expect(stored?.blocker).toBe("waiting on user: line two indented three");

		// Without normalization the embedded newline splits the HTML comment across
		// two markdown lines: line one is an unclosed `<!-- blocker: …` and line two
		// parses as unrecognized syntax, losing the reason and adding an error.
		const md = phasesToMarkdown(phases);
		expect(md.split("\n").filter(line => line.includes("- [!]"))).toHaveLength(1);
		const { phases: parsed, errors } = markdownToPhases(md);
		expect(errors).toEqual([]);
		const parsedA = parsed[0]?.tasks.find(task => task.content === "a");
		expect(parsedA?.status).toBe("blocked");
		expect(parsedA?.blocker).toBe("waiting on user: line two indented three");
	});

	it("creates a phase when append targets a missing phase", async () => {
		const { run } = await init({ Work: ["First"] });
		const result = await run({ op: "append", phase: "Cleanup", items: ["Remove dead code"] });
		expect(layout(result.details?.phases)).toEqual([
			["Work", ["First"]],
			["Cleanup", ["Remove dead code"]],
		]);
	});

	it.each<[string, TodoStatus[]]>([
		["done", ["completed", "completed", "in_progress"]],
		["drop", ["abandoned", "abandoned", "in_progress"]],
	])("%s closes every task in a phase", async (op, expected) => {
		const { run } = await init({ Work: ["First", "Second"], Later: ["Third"] });
		expect(statuses(await run({ op, phase: "Work" }))).toEqual(expected);
	});

	it("refuses done and rm that name no task, and reads items as the tasks", async () => {
		const { run } = await init({ Work: ["First", "Second", "Third"] });
		expect((await run({ op: "rm" })).isError).toBe(true);
		expect((await run({ op: "done" })).isError).toBe(true);
		expect(statuses(await run({ op: "done", items: ["Second"] }))).toEqual(["in_progress", "completed", "pending"]);
	});

	it("view echoes state without mutating it, and reports an empty list", async () => {
		const { session, run } = setup([{ name: "Work", tasks: [pending("First"), pending("Second")] }]);
		const result = await run({ op: "view" });
		expect(statuses(result)).toEqual(["pending", "pending"]);
		expect(session.getTodoPhases?.()?.[0]?.tasks.map(task => task.status)).toEqual(["pending", "pending"]);
		expect(text(result)).toContain("First");
		expect(text(result)).toContain("Second");

		const empty = await setup().run({ op: "view" });
		expect(empty.isError).toBeUndefined();
		expect(text(empty)).toContain("Todo list is empty.");
	});
});

describe("TodoTool lenient argument shapes", () => {
	it("names an empty init phase Tasks so append can target it", async () => {
		for (const args of [
			{ op: "init", phase: "", items: ["First"] },
			{ op: "init", list: [{ phase: "", items: ["First"] }] },
		]) {
			const { run } = setup();
			await run(args);
			const appended = await run({ op: "append", phase: "Tasks", items: ["Second"] });
			expect(appended.isError).toBeUndefined();
			expect(layout(appended.details?.phases)).toEqual([["Tasks", ["First", "Second"]]]);
		}
	});

	const work: TodoPhase[] = [{ name: "Work", tasks: [{ content: "First", status: "in_progress" }] }];
	const stale: TodoPhase[] = [{ name: "Old", tasks: [pending("Stale")] }];
	it.each<[Record<string, unknown>, TodoPhase[], "init" | "append", (string | string[])[][]]>([
		[{ op: "init", items: ["A", "B"] }, [], "init", [["Tasks", ["A", "B"]]]],
		[{ op: "init", phase: "Cleanup", items: ["A"] }, [], "init", [["Cleanup", ["A"]]]],
		// #17346: an empty placeholder list falls back to flat items; a non-empty one wins over them.
		[{ op: "init", list: [], items: ["A"] }, stale, "init", [["Tasks", ["A"]]]],
		[{ op: "init", list: [{ phase: "W", items: ["L"] }], items: ["I"] }, [], "init", [["W", ["L"]]]],
		// Missing op: inferred for unambiguous shapes.
		[{ list: [{ phase: "Fixes", items: ["A"] }] }, [], "init", [["Fixes", ["A"]]]],
		[{ phase: "Work", items: ["Second"] }, work, "append", [["Work", ["First", "Second"]]]],
		[{ items: ["Only"] }, [], "init", [["Tasks", ["Only"]]]],
	])("accepts %j", async (args, initial, op, expected) => {
		const result = await setup(initial).run(args);
		expect(result.isError).toBeUndefined();
		expect(result.details?.op).toBe(op);
		expect(layout(result.details?.phases)).toEqual(expected);
	});

	it.each([
		[{ op: "init" }, ["Missing list for init operation"]],
		[{ op: "init", tasks: ["a", "b"] }, ['unknown field "tasks"', 'list: [{"phase"']],
		[
			{
				op: "init",
				list: [
					{ phase: "", items: ["A"] },
					{ phase: "Tasks", items: ["B"] },
				],
			},
			['Duplicate phase "Tasks"'],
		],
		[{ task: "Something" }, ["Invalid todo arguments", "op"]],
		[{ items: ["Second"] }, []], // ambiguous with existing todos: replace or append
		[{ op: "append", phase: "Work", items: [] }, ["Missing items for append operation"]],
	] as const)("errors on %j without changing state", async (args, messages) => {
		const { session, run } = setup(work);
		const result = await run(args);
		expect(result.isError).toBe(true);
		for (const message of messages) expect(text(result)).toContain(message);
		expect(session.getTodoPhases?.()).toEqual(work);
	});

	it("keeps op required and tolerates stray empty items at the schema boundary, deferring to execute", () => {
		const { tool } = setup();
		expect(tool.parameters({ list: [{ phase: "Fixes", items: ["One"] }] }) instanceof type.errors).toBe(true);
		expect(tool.parameters({ op: "view", items: [] }) instanceof type.errors).toBe(false);
		expect(tool.lenientArgValidation).toBe(true);
	});
});

describe("todoMatchesAnyDescription", () => {
	it.each([
		["  Sonnet  #1: AGENTS Audit  ", ["sonnet #1: agents audit"], true],
		["Sonnet #2: shallow bug scan of diff", ["Sonnet #2"], true],
		["Sonnet #3", ["Sonnet #3: git blame / history check"], true],
		["Fix", ["Fix the auth module bug"], false],
		["Fix the auth module bug", ["Fix"], false],
		["", ["Sonnet #1"], false],
		["Sonnet #1", [""], false],
		["Sonnet #1", [], false],
		["Sonnet #2: shallow bug scan", ["unrelated agent task", "Sonnet #2", "Sonnet #3"], true],
		["Sonnet #2: shallow bug scan", ["Reviewer1AgentsAdherence", "git blame"], false],
		["Audit integration site in renderTodoList", ["Audit integration site in #renderTodoList"], true],
		["Audit AGENTS.md compliance", ["Audit AGENTS md compliance"], true],
	])("%j vs %j → %p", (todo, descriptions, expected) => {
		expect(todoMatchesAnyDescription(todo, descriptions)).toBe(expected);
	});
});
describe("todo result card view layout", () => {
	async function buildThreePhaseAfterDone() {
		const tool = new TodoTool(createSession());
		await tool.execute("init", {
			op: "init",
			list: [
				{ phase: "Alpha", items: ["a1", "a2"] },
				{ phase: "Beta", items: ["b1", "b2"] },
				{ phase: "Gamma", items: ["c1", "c2"] },
			],
		});
		// `done a1` keeps the active task inside Alpha (auto-promotes a2), leaving
		// Beta and Gamma untouched by this update.
		const result = await tool.execute("done", { op: "done", task: "a1" });
		return {
			...result,
			content: result.content.map(part => {
				if (part.type !== "text") throw new Error("Expected a text-only TODO result");
				return part;
			}),
			details: { ...result.details!, op: "view" as const },
		};
	}
	function innerLines(rendered: string): string[] {
		const lines = Bun.stripANSI(rendered)
			.split("\n")
			.filter(line => line.trim() !== "");
		return lines.slice(1, -1).map(line => line.replace(/^│/, "").replace(/│\s*$/, "").trim());
	}
	const describeSnapshotResult = (phases: TodoPhase[], op: "done" | "view" = "done") => ({
		content: [{ type: "text" as const, text: "" }],
		details: { op, phases, storage: "session" as const },
		isError: false,
	});

	it("keeps successful mutations concise even when expanded, while view shows every task", () => {
		const phases: TodoPhase[] = [
			{
				name: "Work",
				tasks: [
					{ content: "finished step", status: "completed" },
					{ content: "next step", status: "pending" },
				],
			},
		];
		const render = (op: "done" | "view", expanded: boolean) =>
			Bun.stripANSI(resultRows(describeSnapshotResult(phases, op) as ToolCallResult, expanded, { op }));
		for (const expanded of [false, true]) {
			const mutation = render("done", expanded);
			expect(mutation).not.toContain("finished step");
			expect(mutation).not.toContain("next step");
			expect(mutation).toContain("1/2");
		}

		const view = render("view", true);
		expect(view).toContain("finished step");
		expect(view).toContain("next step");
	});

	it("renders a forecasted view snapshot from its captured timestamp", () => {
		const forecastAt = Date.parse("2026-09-23T09:00:00.000Z");
		const result = describeSnapshotResult(
			[
				{
					name: "Work",
					tasks: [
						{
							content: "scheduled step",
							status: "in_progress",
							schedule: {
								dependencies: [],
								owner: "Worker",
								resources: [],
								estimate: {
									optimisticSeconds: 60,
									likelySeconds: 90,
									pessimisticSeconds: 150,
									confidence: "high",
									basis: "fixture",
									updatedAt: forecastAt,
								},
								startedAt: forecastAt - 7 * 60_000,
							},
						},
					],
				},
			],
			"view",
		);
		const snapshot = { ...result, details: { ...result.details, forecastAt } } as ToolCallResult;
		const render = () => resultRows(snapshot, true, { op: "view" });
		vi.useFakeTimers();
		try {
			setSystemTime(new Date(forecastAt));
			const firstRender = render();
			expect(Bun.stripANSI(firstRender)).toContain("scheduled step");
			expect(Bun.stripANSI(firstRender)).toContain("age 7m");
			expect(Bun.stripANSI(firstRender)).toContain("active unknown");
			expect(Bun.stripANSI(firstRender)).toContain("remaining estimate 2m");
			expect(Bun.stripANSI(firstRender)).not.toContain("overdue");
			setSystemTime(new Date(forecastAt + 60 * 60_000));
			expect(render()).toBe(firstRender);
		} finally {
			vi.useRealTimers();
			setSystemTime();
			vi.restoreAllMocks();
		}
	});
	it("renders overdue open forecast rows red and preserves the non-overdue status color", () => {
		const now = Date.parse("2026-09-23T10:00:00.000Z");
		const task = (content: string, startedAt: number): TodoItem => ({
			content,
			status: "in_progress",
			schedule: {
				dependencies: [],
				owner: "Worker",
				resources: [],
				estimate: {
					optimisticSeconds: 60,
					likelySeconds: 90,
					pessimisticSeconds: 150,
					confidence: "high",
					basis: "fixture",
					updatedAt: startedAt,
				},
				startedAt,
			},
		});
		const result = describeSnapshotResult(
			[{ name: "Work", tasks: [task("late step", now - 10 * 60_000), task("current step", now)] }],
			"view",
		);
		const rendered = resultRows(
			{ ...result, details: { ...result.details, forecastAt: now } } as ToolCallResult,
			true,
			{ op: "view" },
		);

		expect(rendered).toContain(DARK.fg("error", `${DARK.symbols.symbol("checkbox.unchecked")} late step`));
		expect(rendered).toContain(DARK.fg("accent", `${DARK.symbols.symbol("checkbox.unchecked")} current step`));
		expect(Bun.stripANSI(rendered)).toContain("age 10m");
		expect(Bun.stripANSI(rendered)).toContain("age 0m");
		expect(Bun.stripANSI(rendered)).toContain("active unknown");
		expect(Bun.stripANSI(rendered)).toContain("remaining estimate 2m");
	});

	it("orders view rows topologically across phase sections without changing stored order", () => {
		const phases: TodoPhase[] = [
			{
				name: "Alpha",
				tasks: [
					{ content: "Alpha later", status: "pending", schedule: { dependencies: ["Beta bridge"] } },
					{ content: "Alpha start", status: "pending", schedule: { dependencies: [] } },
				],
			},
			{
				name: "Beta",
				tasks: [{ content: "Beta bridge", status: "pending", schedule: { dependencies: ["Alpha start"] } }],
			},
		];
		const originalOrder = phases.map(phase => phase.tasks.map(task => task.content));
		const result = describeSnapshotResult(phases, "view");
		const rendered = Bun.stripANSI(resultRows(result as ToolCallResult, true, { op: "view" }));
		const start = rendered.indexOf(`${DARK.symbols.symbol("checkbox.unchecked")} Alpha start`);
		const bridge = rendered.indexOf(`${DARK.symbols.symbol("checkbox.unchecked")} Beta bridge`);
		const later = rendered.indexOf(`${DARK.symbols.symbol("checkbox.unchecked")} Alpha later`);
		expect(start).toBeGreaterThanOrEqual(0);
		expect(start).toBeLessThan(bridge);
		expect(bridge).toBeLessThan(later);
		expect(rendered.match(/I\. Alpha/g)?.length).toBe(2);
		expect(phases.map(phase => phase.tasks.map(task => task.content))).toEqual(originalOrder);
	});
	it("drops blank separator lines between view phases", async () => {
		const result = await buildThreePhaseAfterDone();
		const rendered = resultRows(result as ToolCallResult, true, { op: "view" });
		// No empty body line survives between phases.
		expect(innerLines(rendered).every(line => line.length > 0)).toBe(true);
	});
});

describe("todo result card", () => {
	it("renders completed tasks as checked before revealing strikethrough", async () => {
		const { run } = await init({ Execution: ["finish"] });
		const result = await run({ op: "done", task: "finish" });
		const term = todoCard(toolCall({ name: "todo", args: { op: "done", task: "finish" }, result, expanded: true }));
		try {
			expect(Bun.stripANSI(term.rows().join("\n"))).toContain("finish");
			expect(term.rows().join("\n")).not.toContain("\x1b[9m");
			term.tick(TODO_STRIKE_FRAME_MS * (TODO_STRIKE_HOLD_FRAMES + 1));
			expect(Bun.stripANSI(term.rows().join("\n"))).toContain("finish");
			expect(term.rows().join("\n")).toContain("\x1b[9m");
		} finally {
			term.dispose();
		}
	});

	/** `done a1` keeps the active task inside Alpha (auto-promotes a2), leaving Beta and Gamma untouched. */
	async function threePhaseAfterDone() {
		const { run } = await init({ Alpha: ["a1", "a2"], Beta: ["b1", "b2"], Gamma: ["c1", "c2"] });
		return run({ op: "done", task: "a1" });
	}
	const doneArgs = { op: "done", task: "a1" };

	it("collapses untouched phases to a summary while expanding the active phase (#5873)", async () => {
		const rendered = Bun.stripANSI(resultRows(await threePhaseAfterDone(), false, doneArgs));
		for (const shown of ["a1", "a2", "I. Alpha  1/2", "II. Beta", "III. Gamma", "0/2"]) {
			expect(rendered).toContain(shown);
		}
		for (const hidden of ["b1", "b2", "c1", "c2"]) expect(rendered).not.toContain(hidden);
	});

	it("derives the active phase from in_progress/completed signals when call args are unavailable", async () => {
		const rendered = Bun.stripANSI(resultRows(await threePhaseAfterDone(), false));
		expect(rendered).toContain("a2");
		expect(rendered).not.toContain("b1");
		expect(rendered).not.toContain("c1");
	});

	it("shows every phase fully without blank separators when expanded", async () => {
		const rendered = Bun.stripANSI(resultRows(await threePhaseAfterDone(), true, doneArgs));
		for (const task of ["b1", "b2", "c1", "c2"]) expect(rendered).toContain(task);
		const lines = rendered.split("\n").filter(line => line.trim() !== "");
		const inner = lines.slice(1, -1).map(line => line.replace(/^│/, "").replace(/│\s*$/, "").trim());
		expect(inner.every(line => line.length > 0)).toBe(true);
	});

	it("sweeps the just-completed row's strike in the collapsed view", async () => {
		const term = todoCard(toolCall({ name: "todo", args: doneArgs, result: await threePhaseAfterDone() }));
		const strikeSpan = (): string => /\x1b\[9m(.*?)\x1b\[29m/.exec(term.rows().join("\n"))?.[1] ?? "";
		try {
			expect(strikeSpan()).toBe("");
			term.tick(TODO_STRIKE_FRAME_MS * TODO_STRIKE_TOTAL_FRAMES);
			expect(strikeSpan()).toBe("a1");
		} finally {
			term.dispose();
		}
	});
});

describe("selectCollapsedTodos walking viewport (#5873)", () => {
	const mk = (n: number, inProgress: number[] = []): TodoItem[] =>
		Array.from({ length: n }, (_, i) => ({
			content: `Task ${i + 1}`,
			status: inProgress.includes(i + 1) ? "in_progress" : "pending",
		}));
	const names = (...ns: number[]) => ns.map(n => `Task ${n}`);
	const first = (n: number) => mk(n).map(task => task.content);
	const upTo = (n: number) => (task: TodoItem) => Number(task.content.slice(5)) <= n;
	const only =
		(...ns: number[]) =>
		(task: TodoItem) =>
			ns.includes(Number(task.content.slice(5)));
	const done = (content: string, status: TodoStatus = "completed"): TodoItem => ({ content, status });
	const cur: TodoItem = { content: "cur", status: "in_progress" };
	const next = pending("next");

	it.each<[string, TodoItem[], string[], string, ((task: TodoItem) => boolean)?, number?]>([
		["starts at the in-progress task", mk(14, [6]), names(6, 7, 8, 9, 10, 11, 12, 13), "… 6 more todos", only(), 8],
		["leads with the last closed task", [done("a"), done("b", "abandoned"), cur, next], ["b", "cur", "next"], ""],
		["keeps an out-of-order completion as the lead", [cur, next, done("early")], ["early", "cur", "next"], ""],
		["adds the closed lead on top of the open cap", [done("closed"), ...mk(5, [1])], ["closed", ...first(5)], ""],
		["puts matched todos first in todo order", mk(14), names(3, 9, 4, 5, 6), "… 9 more todos", only(3, 9)],
		["counts all hidden work when active and pending todos overflow", mk(10), first(5), "… 5 more todos", upTo(7)],
		["keeps a summary when actives fill the cap (#5878)", mk(7), first(5), "… 2 more todos", upTo(5)],
		["keeps a summary when one active overflows", mk(8), first(5), "… 1 more active todo", upTo(6)],
		["shows a sole trailing pending todo as a real row when active tasks fill the cap", mk(6), first(6), "", upTo(5)],
		["shows a lone hidden pending todo instead of a summary", mk(6, [1]), first(6), ""],
		["shows a lone hidden active todo instead of a summary", mk(6), first(6), "", () => true],
		["returns the whole open set when it fits", mk(3, [2]), first(3), ""],
		["falls back to closed tasks without open work", [done("a"), done("b")], ["a", "b"], ""],
	])("%s", (_label, tasks, expected, summary, matched = () => false, cap = 5) => {
		const selection = selectCollapsedTodos(tasks, matched, cap);
		expect(selection.items.map(task => task.content)).toEqual(expected);
		expect(selection.summary).toBe(summary);
	});
});

describe("todo call card", () => {
	const legacy = {
		ops: [
			{ op: "init", items: ["a", "b", "c"] },
			{ op: "done", task: "a" },
			{ op: "append", phase: "Cleanup", items: ["d"] },
		],
	};
	// #2005: the renderer runs on every streaming delta; malformed partial args must not crash it.
	it.each([
		[{ op: 1 }, []],
		[{ op: "append", phase: "Work", items: "Second" }, []],
		[{ ops: '[{"op":"init"' }, []],
		[{ op: "init", items: ["a", "b", "c"] }, ["init", "3 items"]],
		[legacy, ["init", "3 items", "done", "append", "Cleanup", "1 item"]],
	])("renders %j without throwing", (args, expected) => {
		const rendered = Bun.stripANSI(callRows(args));
		for (const fragment of expected) expect(rendered).toContain(fragment);
	});
});

describe("todo card archived rows", () => {
	it("shows recovered evidence only on an explicit archive view", () => {
		const phases: TodoPhase[] = [{ name: "Live", tasks: [{ content: "Active work", status: "pending" }] }];
		const archivedPhases: TodoPhase[] = [
			{
				name: "Old",
				tasks: [
					{
						content: "Historic completed work",
						status: "completed",
						schedule: {
							startedAt: 1_000,
							finishedAt: 4_000,
							estimate: {
								optimisticSeconds: 1,
								likelySeconds: 2,
								pessimisticSeconds: 5,
								confidence: "high",
								basis: "retained",
								updatedAt: 500,
							},
							executor: {
								workerId: "worker-archive",
								startedAt: 1_000,
								finishedAt: 4_000,
								outcome: "completed",
							},
						},
					},
				],
			},
		];
		function render(op: "view" | "done", explicit: boolean): string {
			const details = { op, phases, storage: "session" as const, ...(explicit ? { archivedPhases } : {}) };
			const result = { content: [{ type: "text" as const, text: "Todo summary" }], details } as ToolCallResult;
			return Bun.stripANSI(resultRows(result, true, { op }));
		}
		const explicit = render("view", true);
		expect(explicit).toContain("Historic completed work");
		expect(explicit).toContain("estimate 2s");
		expect(explicit).toContain("actual 3s");
		expect(explicit).toContain("worker-archive");
		expect(explicit).toContain("executor worker-archive (completed)");
		expect(render("view", false)).not.toContain("Historic completed work");
		expect(render("done", true)).not.toContain("Historic completed work");
	});
	it("renders an archive even when the live plan is empty", () => {
		const result = {
			content: [{ type: "text" as const, text: "Todo list is empty." }],
			details: {
				op: "view" as const,
				storage: "session" as const,
				phases: [],
				archivedPhases: [{ name: "Old", tasks: [{ content: "Archived sole task", status: "completed" as const }] }],
			},
		} as ToolCallResult;
		const rendered = Bun.stripANSI(resultRows(result, true, { op: "view" }));
		expect(rendered).toContain("Archived sole task");
	});
});

describe("todo card sanitization", () => {
	// Mirrored provider snapshots and streaming args are interpolated into terminal output;
	// control sequences and tabs (which punch holes in bordered output) must not survive.
	const ESC = "\u001b[2J";
	const BEL = "\u0007";
	const cardRows = (phases: TodoPhase[], summary = "1/1 tasks completed") =>
		resultRows(
			{
				content: [{ type: "text", text: summary }],
				details: { phases, storage: "session" },
				isError: false,
			} as unknown as ToolCallResult,
			true,
		);
	const one = (name: string, content: string, status: TodoStatus = "pending"): TodoPhase => ({
		name,
		tasks: [{ content, status }],
	});

	it.each<[string, () => string, string[], string[]]>([
		["a task label", () => cardRows([one("Exec", `clear${ESC}screen${BEL}bell`)]), [ESC, BEL], ["clear", "screen"]],
		[
			"a blocker note",
			() =>
				cardRows([
					{ name: "Exec", tasks: [{ content: "ship it", status: "blocked", blocker: `waiting${ESC}here` }] },
				]),
			[ESC],
			["waiting"],
		],
		["a completed label", () => cardRows([one("Exec", `done${ESC}task`, "completed")]), [ESC], ["done"]],
		["a phase header", () => cardRows([one(`Set${ESC}up`, "a"), one("Ship", "b")]), [ESC], ["Set", "up"]],
		["the zero-task fallback", () => cardRows([], `Todo${ESC}not mirrored`), [ESC], ["not mirrored"]],
		["result tabs", () => cardRows([one("Set\tup", "ship\tit", "in_progress"), one("B", "b")]), ["\t"], ["Set"]],
		[
			"blocker tabs",
			() =>
				cardRows([{ name: "Exec", tasks: [{ content: "ship it", status: "blocked", blocker: "waiting\there" }] }]),
			["\t"],
			["waiting"],
		],
		["fallback tabs", () => cardRows([], "Todo\tnot mirrored"), ["\t"], ["not mirrored"]],
		["stream", () => callRows({ op: "done", task: `ship${ESC}it`, phase: `Ex${BEL}ec` }), [ESC, BEL], ["ship", "Ex"]],
		["stream tabs", () => callRows({ op: "done", task: "ship\tit" }), ["\t"], ["ship", "it"]],
	])("sanitizes %s", (_label, render, forbidden, readable) => {
		const rendered = render();
		for (const bytes of forbidden) expect(rendered).not.toContain(bytes);
		for (const fragment of readable) expect(Bun.stripANSI(rendered)).toContain(fragment);
	});
});

describe("todo schedule rejects copied estimates", () => {
	const triple = (optimisticSeconds: number, likelySeconds: number, pessimisticSeconds: number) => ({
		optimisticSeconds,
		likelySeconds,
		pessimisticSeconds,
		confidence: "medium" as const,
		basis: "calibration fixture",
	});
	const rows = ["a", "b", "c", "d"];
	async function schedule(tool: TodoTool, id: string, estimates: Array<ReturnType<typeof triple>>) {
		return tool
			.execute(id, {
				op: "schedule",
				updates: estimates.map((estimate, index) => ({ task: rows[index]!, dependencies: [], estimate })),
			})
			.then(
				result => ({
					ok: (result as { isError?: boolean }).isError !== true,
					text: result.content.map(part => (part.type === "text" ? part.text : "")).join("\n"),
				}),
				error => ({ ok: false as const, text: String(error) }),
			);
	}
	async function estimateOf(tool: TodoTool, task: string) {
		const view = await tool.execute("view", { op: "view" });
		return view.details?.phases[0]?.tasks.find(row => row.content === task)?.schedule?.estimate;
	}

	it("skips copied estimates while applying other fields and valid rows", async () => {
		const tool = new TodoTool(createSession());
		const initial = await tool.execute("init", { op: "init", list: [{ phase: "Work", items: rows }] });
		const outcome = await tool
			.execute("same", {
				op: "schedule",
				updates: rows.map((task, index) => ({
					task,
					owner: `worker-${task}`,
					dependencies: index ? ["a"] : [],
					evidence: `progress ${task}`,
					estimate: index < 3 ? triple(1200, 2400, 3600) : triple(60, 120, 240),
				})),
			})
			.then(result => ({
				result,
				ok: !result.isError,
				text: result.content.map(part => (part.type === "text" ? part.text : "")).join("\n"),
			}));
		expect(outcome.ok).toBe(true);
		const firstLine = outcome.text.split("\n")[0]!;
		expect(firstLine.length).toBeLessThanOrEqual(100);
		expect(firstLine).toContain('Re-estimate "a" individually');
		expect(firstLine).toContain("+2 more rows");
		expect(firstLine).not.toStartWith("3 rows in this schedule call");
		expect(outcome.text).toContain(
			"3 rows in this schedule call share the same optimistic/likely/pessimistic estimate 1200/2400/3600 s",
		);
		expect(outcome.text).toContain('"a", "b", "c"');
		expect(outcome.text).toContain("estimate each row separately");
		const view = await tool.execute("view", { op: "view" });
		for (const row of view.details!.phases[0]!.tasks) {
			expect(row.schedule?.owner).toBe(`worker-${row.content}`);
			expect(row.schedule?.progress?.evidence).toBe(`progress ${row.content}`);
		}
		expect(view.details!.phases[0]!.tasks[1]!.schedule?.dependencies).toEqual(["a"]);
		expect(await estimateOf(tool, "d")).toMatchObject({ likelySeconds: 120 });
		expect(await estimateOf(tool, "a")).toBeUndefined();
		const entries = [initial, outcome.result].map((result, index) => ({
			type: "message",
			id: String(index),
			parentId: index ? "0" : null,
			timestamp: new Date().toISOString(),
			message: { role: "toolResult", toolName: "todo", toolCallId: String(index), ...result, timestamp: Date.now() },
		})) as SessionEntry[];
		const restored = getLatestTodoPhasesFromEntries(entries)[0]!.tasks;
		expect(restored[0]!.schedule?.owner).toBe("worker-a");
		expect(restored[0]!.schedule?.estimate).toBeUndefined();
		expect(restored[3]!.schedule?.estimate?.likelySeconds).toBe(120);
	});

	it("accepts two rows that share a triple and three rows with distinct triples", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("init", { op: "init", list: [{ phase: "Work", items: rows }] });
		expect((await schedule(tool, "two", [triple(60, 120, 240), triple(60, 120, 240), triple(30, 90, 600)])).ok).toBe(
			true,
		);
		expect(
			(await schedule(tool, "distinct", [triple(60, 120, 240), triple(61, 130, 250), triple(30, 90, 600)])).ok,
		).toBe(true);
		expect((await estimateOf(tool, "b"))?.likelySeconds).toBe(130);
	});

	it("counts only rows whose estimate changes, so resending an accepted plan is not refused", async () => {
		const tool = new TodoTool(createSession());
		await tool.execute("init", { op: "init", list: [{ phase: "Work", items: rows }] });
		expect(
			(await schedule(tool, "first", [triple(60, 120, 240), triple(61, 130, 250), triple(30, 90, 600)])).ok,
		).toBe(true);
		// Re-estimating one row to a value two others already hold stays at two rows per triple.
		expect(
			(await schedule(tool, "again", [triple(60, 120, 240), triple(61, 130, 250), triple(60, 120, 240)])).ok,
		).toBe(true);
	});

	it("replays a recorded call that carried a copied triple, so an older session still loads", () => {
		const phases = [{ name: "Work", tasks: rows.map(content => ({ content, status: "pending" as const })) }];
		const same = triple(1200, 2400, 3600);
		const entries = [
			{
				type: "custom",
				customType: "user_todo_edit",
				data: { phases },
				id: "base",
				parentId: null,
				timestamp: "2026-10-01T10:00:00.000Z",
			},
			{
				type: "message",
				id: "copied",
				parentId: "base",
				timestamp: "2026-10-01T10:00:01.000Z",
				message: {
					role: "toolResult",
					toolCallId: "copied",
					toolName: "todo",
					content: [],
					details: {
						op: "schedule",
						edit: {
							v: 1,
							kind: "op",
							at: 1_790_000_000_000,
							op: "schedule",
							params: {
								op: "schedule",
								updates: rows.slice(0, 3).map(task => ({ task, dependencies: [], estimate: same })),
							},
						},
					},
					isError: false,
					timestamp: 1_790_000_000_000,
				},
			},
		] as SessionEntry[];
		const restored = getLatestTodoPhasesFromEntries(entries);
		expect(restored[0]?.tasks[2]?.schedule?.estimate?.likelySeconds).toBe(2400);
	});
});
