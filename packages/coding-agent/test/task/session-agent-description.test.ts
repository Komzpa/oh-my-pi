import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type AgentDefinition, TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const tagged = (name: string, selector: string): AgentDefinition => ({
	name,
	description: `Pinned to ${selector}.`,
	systemPrompt: "You are a task agent.",
	model: [selector],
	source: "bundled",
});

function createTool(getSessionAgents: () => AgentDefinition[], advertisedSessionAgents?: () => AgentDefinition[]) {
	const session = {
		cwd: "/tmp/omp-session-agent-description",
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents,
		advertisedSessionAgents,
	};
	return TaskTool.create(session as unknown as ToolSession);
}

describe("task description session agents", () => {
	beforeEach(() => {
		const task: AgentDefinition = { name: "task", description: "General", systemPrompt: "", source: "bundled" };
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [task], projectAgentsDir: null });
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps session model tags out of the cached schema across registrations", async () => {
		const live = [tagged("m1", "b/y")];
		const tool = await createTool(
			() => live,
			() => [tagged("m1", "b/y")],
		);
		expect(tool.description).not.toContain("`m1`");
		expect(tool.description).not.toContain("b/y");

		// A mid-session registration only reaches the live set; the description is part of the provider
		// tool prefix, and mutating it would drop the prompt cache for the whole turn.
		const frozen = tool.description;
		live.push(tagged("m2", "c/w"));
		expect(tool.description).toBe(frozen);
	});

	it("keeps embedded session tags out of the schema too", async () => {
		const live: AgentDefinition[] = [];
		const tool = await createTool(() => live);
		expect(tool.description).not.toContain("`m1`");
		live.push(tagged("m1", "b/y"));
		expect(tool.description).not.toContain("`m1`");
	});
});
