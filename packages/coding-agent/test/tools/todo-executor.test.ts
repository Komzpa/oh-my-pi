import { expect, it } from "bun:test";
import {
	applyTodoExecutorObservation,
	findRespawnOwnerRows,
	findTodoExecutorTarget,
} from "../../src/tools/todo-executor";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";

it("persists a linked worker's profile, resolved model and actual lifecycle times on one row", () => {
	const phases: TodoPhase[] = [
		{
			name: "Work",
			tasks: [
				{ content: "Merge branch", status: "in_progress", schedule: { owner: "MergeWorker" } },
				{ content: "Neighbor", status: "pending", schedule: { owner: "Main" } },
			],
		},
	];
	const started = applyTodoExecutorObservation(phases, {
		workerId: "MergeWorker",
		agentProfile: "luna",
		startedAt: 1000,
	});
	expect(started?.[0]?.tasks[0]?.schedule?.executor).toEqual({
		workerId: "MergeWorker",
		agentProfile: "luna",
		startedAt: 1000,
	});
	const finished = applyTodoExecutorObservation(started!, {
		workerId: "MergeWorker",
		agentProfile: "luna",
		resolvedModel: "openai/gpt-6-luna",
		thinkingLevel: "high",
		startedAt: 1000,
		finishedAt: 2500,
	});
	expect(finished?.[0]?.tasks[0]?.schedule?.executor).toEqual({
		workerId: "MergeWorker",
		agentProfile: "luna",
		resolvedModel: "openai/gpt-6-luna",
		thinkingLevel: "high",
		startedAt: 1000,
		finishedAt: 2500,
	});
	expect(finished?.[0]?.tasks[1]?.schedule?.executor).toBeUndefined();
	expect(
		applyTodoExecutorObservation(finished!, {
			workerId: "MergeWorker",
			agentProfile: "luna",
			startedAt: 1000,
			finishedAt: 2500,
		}),
	).toBeUndefined();
});

it("links an exact task description and declines ambiguous or unrelated descriptions", () => {
	const phases: TodoPhase[] = [
		{
			name: "Work",
			tasks: [
				{ content: "Review schema", status: "pending" },
				{ content: "Review schema", status: "pending" },
				{ content: "Deploy", status: "pending" },
			],
		},
	];
	expect(
		applyTodoExecutorObservation(phases, { workerId: "A", description: "Review schema", startedAt: 1 }),
	).toBeUndefined();
	expect(
		applyTodoExecutorObservation(phases, { workerId: "A", description: "Unrelated", startedAt: 1 }),
	).toBeUndefined();
	expect(
		applyTodoExecutorObservation(phases, { workerId: "A", description: "Deploy", startedAt: 1 })?.[0]?.tasks[2]
			?.schedule?.executor?.workerId,
	).toBe("A");
});

it("links a worker from task text, assigns owner and starts a pending row", () => {
	const phases: TodoPhase[] = [
		{
			name: "Work",
			tasks: [
				{ content: "Review API response", status: "pending" },
				{ content: "Review API response and add regression", status: "pending" },
			],
		},
	];

	const updated = applyTodoExecutorObservation(phases, {
		workerId: "Worker-1",
		agentProfile: "task",
		description: "Regression scout",
		taskText: "Please Review API response and add regression before reporting back.",
		startedAt: 10,
		runningWorkerIds: new Set(["Worker-1"]),
	});

	expect(
		updated?.[0]?.tasks.map(task => ({ content: task.content, status: task.status, owner: task.schedule?.owner })),
	).toEqual([
		{ content: "Review API response", status: "pending", owner: undefined },
		{ content: "Review API response and add regression", status: "in_progress", owner: "Worker-1" },
	]);
	expect(updated?.[0]?.tasks[1]?.schedule?.executor).toEqual({
		workerId: "Worker-1",
		agentProfile: "task",
		startedAt: 10,
	});
});

it("does not link a short row title found inside unrelated task text", () => {
	const phases: TodoPhase[] = [{ name: "Work", tasks: [{ content: "Push", status: "pending" }] }];
	expect(
		applyTodoExecutorObservation(phases, {
			workerId: "Worker-1",
			taskText: "Run the six browser shards; do not push anything.",
			startedAt: 10,
			runningWorkerIds: new Set(["Worker-1"]),
		}),
	).toBeUndefined();
});

it("leaves ambiguous task-text matches unchanged", () => {
	const phases: TodoPhase[] = [
		{
			name: "Work",
			tasks: [
				{ content: "Read logs", status: "pending" },
				{ content: "Read logs", status: "pending" },
			],
		},
	];

	expect(
		applyTodoExecutorObservation(phases, {
			workerId: "Worker-1",
			taskText: "Read logs and report the key failure.",
			startedAt: 10,
			runningWorkerIds: new Set(["Worker-1"]),
		}),
	).toBeUndefined();
});

it("does not take a row owned by another running worker", () => {
	const phases: TodoPhase[] = [
		{
			name: "Work",
			tasks: [
				{
					content: "Inspect database migration",
					status: "pending",
					schedule: { owner: "Worker-A" },
				},
			],
		},
	];

	expect(
		applyTodoExecutorObservation(phases, {
			workerId: "Worker-B",
			taskText: "Inspect database migration and summarize blockers.",
			startedAt: 10,
			runningWorkerIds: new Set(["Worker-A", "Worker-B"]),
		}),
	).toBeUndefined();
});

it("records terminal outcome without closing the row", () => {
	const phases: TodoPhase[] = [
		{
			name: "Work",
			tasks: [
				{
					content: "Run preflight",
					status: "in_progress",
					schedule: {
						owner: "Worker-1",
						executor: { workerId: "Worker-1", agentProfile: "task", startedAt: 10 },
					},
				},
			],
		},
	];

	const updated = applyTodoExecutorObservation(phases, {
		workerId: "Worker-1",
		agentProfile: "task",
		startedAt: 10,
		finishedAt: 20,
		outcome: "failed",
		runningWorkerIds: new Set(["Worker-1"]),
	});

	expect(updated?.[0]?.tasks[0]).toMatchObject({
		content: "Run preflight",
		status: "in_progress",
		schedule: {
			owner: "Worker-1",
			executor: { workerId: "Worker-1", agentProfile: "task", startedAt: 10, finishedAt: 20, outcome: "failed" },
		},
	});
});

it("replaces a finished executor when a successor worker contains the row title", () => {
	const phases: TodoPhase[] = [
		{
			name: "Restarted",
			tasks: [
				{
					content: "Restore Schedule Gantt painted rows and targets",
					status: "pending",
					schedule: {
						owner: "ScheduleGanttUiOwner",
						executor: {
							workerId: "ScheduleGanttUiOwner",
							agentProfile: "task",
							startedAt: 100,
							finishedAt: 200,
							outcome: "completed",
						},
					},
				},
			],
		},
	];

	const updated = applyTodoExecutorObservation(phases, {
		workerId: "ScheduleGanttUiOwner-2",
		agentProfile: "task",
		taskText: "Restore Schedule Gantt painted rows and targets. Continue from the last checkpoint.",
		startedAt: 300,
		runningWorkerIds: new Set(["ScheduleGanttUiOwner-2"]),
	});

	expect(updated?.[0]?.tasks[0]).toMatchObject({
		status: "in_progress",
		schedule: {
			owner: "ScheduleGanttUiOwner-2",
			executor: { workerId: "ScheduleGanttUiOwner-2", agentProfile: "task", startedAt: 300 },
		},
	});
	expect(updated?.[0]?.tasks[0]?.schedule?.executor?.finishedAt).toBeUndefined();
	expect(updated?.[0]?.tasks[0]?.schedule?.executor?.outcome).toBeUndefined();
});

it("replaces a finished owner from omp's collision suffix without title text", () => {
	const phases: TodoPhase[] = [
		{
			name: "Restarted",
			tasks: [
				{
					content: "Restore search release UI",
					status: "pending",
					schedule: {
						owner: "SearchReleaseUiOwner",
						executor: { workerId: "SearchReleaseUiOwner", startedAt: 100, finishedAt: 200 },
					},
				},
			],
		},
	];

	const updated = applyTodoExecutorObservation(phases, {
		workerId: "SearchReleaseUiOwner-2",
		startedAt: 300,
		runningWorkerIds: new Set(["SearchReleaseUiOwner-2"]),
	});

	expect(updated?.[0]?.tasks[0]).toMatchObject({
		status: "in_progress",
		schedule: {
			owner: "SearchReleaseUiOwner-2",
			executor: { workerId: "SearchReleaseUiOwner-2", startedAt: 300 },
		},
	});
	expect(updated?.[0]?.tasks[0]?.schedule?.executor?.finishedAt).toBeUndefined();
});

it("replaces a finished chained owner when the successor has the same collision base", () => {
	const phases: TodoPhase[] = [
		{
			name: "Restarted",
			tasks: [
				{
					content: "Restore systems cue interaction",
					status: "pending",
					schedule: {
						owner: "SystemsCueInteractionOwner-3-2",
						executor: { workerId: "SystemsCueInteractionOwner-3-2", startedAt: 100, finishedAt: 200 },
					},
				},
			],
		},
	];

	const updated = applyTodoExecutorObservation(phases, {
		workerId: "SystemsCueInteractionOwner-4",
		startedAt: 300,
		runningWorkerIds: new Set(["SystemsCueInteractionOwner-4"]),
	});

	expect(updated?.[0]?.tasks[0]).toMatchObject({
		status: "in_progress",
		schedule: {
			owner: "SystemsCueInteractionOwner-4",
			executor: { workerId: "SystemsCueInteractionOwner-4", startedAt: 300 },
		},
	});
	expect(updated?.[0]?.tasks[0]?.schedule?.executor?.finishedAt).toBeUndefined();
});

it("does not replace a row while the previous executor is still running", () => {
	const phases: TodoPhase[] = [
		{
			name: "Restarted",
			tasks: [
				{
					content: "Restore media release contract handoff",
					status: "pending",
					schedule: {
						owner: "MediaReleaseContractOwner",
						executor: { workerId: "MediaReleaseContractOwner", startedAt: 100 },
					},
				},
			],
		},
	];

	expect(
		applyTodoExecutorObservation(phases, {
			workerId: "MediaReleaseContractOwner-2",
			taskText: "Restore media release contract handoff. Continue from the last checkpoint.",
			startedAt: 300,
			runningWorkerIds: new Set(["MediaReleaseContractOwner", "MediaReleaseContractOwner-2"]),
		}),
	).toBeUndefined();
});

it("does not treat a different owner that merely starts with the same letters as a collision suffix", () => {
	const phases: TodoPhase[] = [
		{
			name: "Restarted",
			tasks: [
				{
					content: "Restore systems cue interaction",
					status: "pending",
					schedule: {
						owner: "X",
						executor: { workerId: "X", startedAt: 100, finishedAt: 200 },
					},
				},
			],
		},
	];

	expect(
		applyTodoExecutorObservation(phases, {
			workerId: "Xyz-2",
			startedAt: 300,
			runningWorkerIds: new Set(["Xyz-2"]),
		}),
	).toBeUndefined();
});

function respawnPhases(owner: string): TodoPhase[] {
	return [
		{
			name: "Video craft",
			tasks: [{ content: "Render the accepted cut", status: "in_progress", schedule: { owner } }],
		},
	];
}

it("relinks a base-named row to a parent-prefixed -3 respawn", () => {
	expect(
		findRespawnOwnerRows(respawnPhases("FooBar"), {
			requestedName: "FooBar",
			workerId: "Parent.FooBar-3",
			runningWorkerIds: new Set(["Parent.FooBar-3"]),
		}),
	).toEqual(["Render the accepted cut"]);
});

it("relinks a settled earlier bump to the newest suffixed respawn", () => {
	expect(
		findRespawnOwnerRows(respawnPhases("FooBar-2"), {
			requestedName: "FooBar",
			workerId: "FooBar-3",
			runningWorkerIds: new Set(["FooBar-3"]),
		}),
	).toEqual(["Render the accepted cut"]);
});

it("does not steal a row owned by another still-running bump", () => {
	expect(
		findRespawnOwnerRows(respawnPhases("FooBar-2"), {
			requestedName: "FooBar",
			workerId: "FooBar-3",
			runningWorkerIds: new Set(["FooBar-2", "FooBar-3"]),
		}),
	).toEqual([]);
});

it("keeps empirical attempt ratios tied to the first dispatch estimate after a redo", () => {
	const phases: TodoPhase[] = [
		{
			name: "Work",
			tasks: [
				{
					content: "Crash layout",
					status: "pending",
					schedule: {
						owner: "Coder",
						estimate: {
							optimisticSeconds: 30,
							likelySeconds: 60,
							pessimisticSeconds: 90,
							confidence: "high",
							basis: "initial scope",
							updatedAt: 1,
						},
					},
				},
			],
		},
	];
	const first = applyTodoExecutorObservation(phases, { workerId: "Coder", startedAt: 1000 })!;
	first[0].tasks[0].schedule!.estimate!.likelySeconds = 600;
	const redo = applyTodoExecutorObservation(first, { workerId: "Coder", startedAt: 2000 })!;
	expect(redo[0].tasks[0].schedule!.riskEstimateMeanSeconds).toBe(60);
});

it("a successor launch resets reestimates without erasing prior attempt evidence", () => {
	const phases: TodoPhase[] = [
		{
			name: "Work",
			tasks: [
				{
					content: "Adaptive levels",
					status: "in_progress",
					schedule: { owner: "Adaptive-6", reestimateCount: 4, progress: { at: 1, evidence: "old artifact" } },
				},
			],
		},
	];
	const updated = applyTodoExecutorObservation(phases, {
		row: "Adaptive levels",
		workerId: "Adaptive-7",
		startedAt: 120000,
		runningWorkerIds: new Set(),
	});
	expect(updated?.[0]?.tasks[0]?.schedule?.reestimateCount).toBe(0);
	expect(updated?.[0]?.tasks[0]?.schedule?.progress?.evidence).toBe("old artifact");
	const same = applyTodoExecutorObservation(updated!, {
		row: "Adaptive levels",
		workerId: "Adaptive-7",
		startedAt: 120000,
		finishedAt: 180000,
	});
	expect(same?.[0]?.tasks[0]?.schedule?.reestimateCount).toBe(0);
});

it("implicit reviewers cannot acquire a writer row through historical ids or collision suffixes", () => {
	const phases: TodoPhase[] = [
		{
			name: "Work",
			tasks: [
				{
					content: "Repair stakeholder scenario",
					status: "in_progress",
					schedule: {
						owner: "Scenario-4",
						workerIds: ["Scenario", "Scenario-3"],
						executor: { workerId: "Scenario-4", startedAt: 10 },
					},
				},
			],
		},
	];
	for (const workerId of ["Scenario-3", "Scenario-5"]) {
		expect(
			applyTodoExecutorObservation(phases, {
				workerId,
				agentProfile: "reviewer",
				startedAt: 20,
				runningWorkerIds: new Set([workerId]),
			}),
		).toBeUndefined();
	}
	const assigned = applyTodoExecutorObservation(phases, {
		workerId: "Review",
		row: "Repair stakeholder scenario",
		agentProfile: "reviewer",
		startedAt: 20,
		runningWorkerIds: new Set(["Review"]),
	});
	expect(assigned?.[0]?.tasks[0]?.schedule?.owner).toBe("Review");
});

it("plan-doctor and retro-facilitator do not bind to open rows mentioned in taskText", () => {
	const rowTitle = "Measure F01 and F06-canonical cold upload-to-publish under 300s";
	const phases: TodoPhase[] = [
		{
			name: "Takeover",
			tasks: [
				{
					content: rowTitle,
					status: "pending",
					schedule: {
						owner: "SpeedUpLiveLayerUpsert-38",
						attemptHistory: [
							{
								attemptId: "a1",
								workerName: "SpeedUpLiveLayerUpsert",
								resolvedModel: "test",
								effort: "medium",
								startedAt: 10,
								finishedAt: 20,
								durationMs: 10,
								terminalStatus: "failed",
								deliverablePaths: [],
							},
						],
					},
				},
			],
		},
	];
	const taskText = `# Open rows\n- ${rowTitle}`;

	for (const agentProfile of ["plan-doctor", "retro-facilitator"]) {
		expect(
			findTodoExecutorTarget(phases, {
				workerId: "ReplanLaunchReadiness",
				agentProfile,
				taskText,
				startedAt: 30,
				runningWorkerIds: new Set(["ReplanLaunchReadiness"]),
			}),
		).toBeUndefined();
		expect(
			applyTodoExecutorObservation(phases, {
				workerId: "ReplanLaunchReadiness",
				agentProfile,
				taskText,
				startedAt: 30,
				runningWorkerIds: new Set(["ReplanLaunchReadiness"]),
			}),
		).toBeUndefined();
	}

	// Negative control: an executor role with the same taskText still binds.
	expect(
		findTodoExecutorTarget(phases, {
			workerId: "FreshMeasureWorker",
			agentProfile: "coder",
			taskText,
			startedAt: 30,
			runningWorkerIds: new Set(["FreshMeasureWorker"]),
		})?.content,
	).toBe(rowTitle);

	// Explicit row: still binds even for plan-doctor.
	expect(
		findTodoExecutorTarget(phases, {
			workerId: "ExplicitPlanDoc",
			row: rowTitle,
			agentProfile: "plan-doctor",
			taskText,
			startedAt: 30,
			runningWorkerIds: new Set(["ExplicitPlanDoc"]),
		})?.content,
	).toBe(rowTitle);
});
