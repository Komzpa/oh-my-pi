import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { TodoTracker, type TodoTrackerHost } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";

const ROW_TITLE = "Measure F01 and F06-canonical cold upload-to-publish under 300s";

const AGENTS: AgentDefinition[] = [
	{
		name: "plan-doctor",
		description: "Repair a collapsed plan without running code.",
		systemPrompt: "You repair the plan.",
		tools: ["read", "grep", "glob", "find", "task"],
		source: "bundled",
	},
	{
		name: "qa-auditor",
		description: "Read-only auditor.",
		systemPrompt: "You audit.",
		tools: ["read", "grep", "bash"],
		source: "bundled",
	},
	{
		name: "coder",
		description: "Code writer.",
		systemPrompt: "You code.",
		source: "bundled",
	},
];

function makePhases(): TodoPhase[] {
	return [
		{
			name: "WindowSeat takeover",
			tasks: [
				{
					content: ROW_TITLE,
					status: "pending",
					schedule: {
						owner: "SpeedUpLiveLayerUpsert-38",
						attemptHistory: Array.from({ length: 3 }, (_, index) => ({
							attemptId: `a-${index}`,
							workerName: index === 0 ? "SpeedUpLiveLayerUpsert" : `SpeedUpLiveLayerUpsert-${index}`,
							resolvedModel: "test",
							effort: "medium",
							startedAt: 100 + index,
							finishedAt: 110 + index,
							durationMs: 10,
							terminalStatus: "failed" as const,
							deliverablePaths: [],
						})),
					},
				},
			],
		},
	];
}

function makeSession(tracker: TodoTracker): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({ "task.isolation.enabled": false, "task.batch": true }),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getTodoPhases: () => tracker.phases,
		getTodoSnapshot: () => tracker.snapshot,
		setTodoPhases: (next: TodoPhase[]) => tracker.setPhases(next),
		persistTodoPhases: () => {},
		registerDisposeCallback: () => {},
	} as unknown as ToolSession;
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it("plan-doctor listing open rows keeps its requested name and does not hijack the row", async () => {
	const tracker = new TodoTracker({} as TodoTrackerHost);
	tracker.setPhases(makePhases());
	const spawned: Array<{ id: string | undefined; agent: string }> = [];
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: AGENTS, projectAgentsDir: null });
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async (options): Promise<SingleResult> => {
		spawned.push({ id: options.id, agent: options.agent.name });
		return {
			index: options.index ?? 0,
			id: options.id ?? "X",
			agent: options.agent.name,
			agentSource: "bundled",
			task: options.task,
			assignment: options.task,
			exitCode: 0,
			output: "replan done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		};
	});

	const tool = await TaskTool.create(makeSession(tracker));
	await tool.execute("tc-plan", {
		context: "replan",
		tasks: [
			{
				name: "ReplanLaunchReadiness",
				agent: "plan-doctor",
				task: `# Open rows\n- ${ROW_TITLE}`,
			},
		],
	});

	expect(spawned).toEqual([{ id: "ReplanLaunchReadiness", agent: "plan-doctor" }]);
	expect(tracker.snapshot[0]?.tasks[0]?.schedule?.owner).toBe("SpeedUpLiveLayerUpsert-38");
	expect(tracker.snapshot[0]?.tasks[0]?.status).toBe("pending");
});

it("qa-auditor without explicit row does not bind or rename to writer collision chain", async () => {
	const tracker = new TodoTracker({} as TodoTrackerHost);
	tracker.setPhases(makePhases());
	const spawned: Array<{ id: string | undefined; agent: string }> = [];
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: AGENTS, projectAgentsDir: null });
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async (options): Promise<SingleResult> => {
		spawned.push({ id: options.id, agent: options.agent.name });
		return {
			index: options.index ?? 0,
			id: options.id ?? "X",
			agent: options.agent.name,
			agentSource: "bundled",
			task: options.task,
			assignment: options.task,
			exitCode: 0,
			output: "audit done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		};
	});

	const tool = await TaskTool.create(makeSession(tracker));
	await tool.execute("tc-audit", {
		context: "audit",
		tasks: [
			{
				name: "AuditF06Timing",
				agent: "qa-auditor",
				task: `Check evidence for ${ROW_TITLE}`,
			},
		],
	});

	expect(spawned).toEqual([{ id: "AuditF06Timing", agent: "qa-auditor" }]);
	expect(tracker.snapshot[0]?.tasks[0]?.schedule?.owner).toBe("SpeedUpLiveLayerUpsert-38");
});

it("negative control: coder retry on the same row still uses the writer collision chain", async () => {
	const tracker = new TodoTracker({} as TodoTrackerHost);
	tracker.setPhases(makePhases());
	const spawned: Array<{ id: string | undefined; agent: string }> = [];
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: AGENTS, projectAgentsDir: null });
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async (options): Promise<SingleResult> => {
		spawned.push({ id: options.id, agent: options.agent.name });
		return {
			index: options.index ?? 0,
			id: options.id ?? "X",
			agent: options.agent.name,
			agentSource: "bundled",
			task: options.task,
			assignment: options.task,
			exitCode: 0,
			output: "retry done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		};
	});

	const tool = await TaskTool.create(makeSession(tracker));
	await tool.execute("tc-coder", {
		context: "retry",
		tasks: [
			{
				name: "FreshRetryWorker",
				agent: "coder",
				task: `Continue ${ROW_TITLE}`,
			},
		],
	});

	expect(spawned).toEqual([{ id: "SpeedUpLiveLayerUpsert-4", agent: "coder" }]);
});
