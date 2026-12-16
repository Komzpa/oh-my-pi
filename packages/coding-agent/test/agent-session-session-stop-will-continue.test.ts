/**
 * Producer contract: when a session_stop hook schedules a hidden continuation turn, the
 * extension agent_end for that intermediate settle sets willContinue so subscribers (Warp)
 * do not emit a terminal stop before the continuation runs.
 */
import { expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({ openai: "openai-test-key" });

it("marks extension agent_end willContinue when session_stop schedules a hidden turn", async () => {
	const agentEnds: Array<boolean | undefined> = [];
	let sessionStopCalls = 0;
	// Partial ExtensionRunner double: only the surfaces on the session_stop continuation path.
	const extensionRunner = {
		emit: async (event: { type: string; willContinue?: boolean }) => {
			if (event.type === "agent_end") agentEnds.push(event.willContinue);
		},
		emitBeforeAgentStart: async () => undefined,
		hasHandlers: (eventType: string) => eventType === "session_stop",
		// Only the first settle schedules a continuation; later settles are terminal.
		emitSessionStop: async () =>
			++sessionStopCalls === 1 ? { continue: true, additionalContext: "hook says continue" } : undefined,
	} as unknown as ExtensionRunner;
	const { session, mock } = h.create({
		model: getBundledModel("openai", "gpt-5")!,
		mock: {
			responses: [
				{ content: ["first settle"], stopReason: "stop" },
				{ content: ["after session_stop continuation"], stopReason: "stop" },
			],
		},
		settings: { "compaction.enabled": false, "retry.enabled": false },
		defaultRole: true,
		extensionRunner,
	});

	await session.prompt("Trigger session_stop continuation");
	await session.waitForIdle();

	expect(sessionStopCalls).toBe(2);
	expect(mock.calls).toHaveLength(2);
	expect(agentEnds).toHaveLength(2);
	expect(agentEnds[0]).toBe(true);
	expect(agentEnds[1]).toBeFalsy();
	expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});

for (const scenario of ["provider-error", "text-only", "tool-progress"] as const) {
	it(`settles blocked stops safely: ${scenario}`, async () => {
		const model = getBundledModel("openai", "gpt-5")!;
		let requests = 0;
		let tools = 0;
		const probeTool = {
			...stubTool("probe", async () => {
				tools++;
				return { content: [{ type: "text", text: "progress" }] };
			}),
			description: "Progress probe",
			approval: "read" as const,
		};
		const manager = SessionManager.inMemory();
		const runner = await h.extensions(pi => {
			pi.on("session_stop", () => ({ decision: "block", reason: "Continue the pending work" }));
		}, manager);
		const { session, agent } = h.create({
			model,
			tools: [probeTool],
			sessionManager: manager,
			extensionRunner: runner,
			settings: { "compaction.enabled": false, "retry.enabled": false },
			mock: {
				handler: () => {
					requests++;
					// Bound the broken implementation by requests, not a timeout.
					if (requests > 24) return { stopReason: "aborted", content: [] };
					if (scenario === "provider-error") {
						return { stopReason: "error", errorMessage: "HTTP 429 rate_limit_error retry-after-ms=46953000" };
					}
					if (scenario === "tool-progress" && requests === 8) {
						return { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
					}
					return { content: ["Still working"], stopReason: "stop" };
				},
			},
		});
		await session.prompt("Start");
		await session.waitForIdle();
		expect(session.isStreaming).toBe(false);
		expect(requests).toBe(scenario === "provider-error" ? 1 : scenario === "tool-progress" ? 17 : 9);
		if (scenario === "provider-error") {
			expect(
				agent.state.messages.filter(
					message => message.role === "custom" && message.customType === "session-stop-continuation",
				),
			).toHaveLength(0);
			expect(session.getLastAssistantMessage()?.stopReason).toBe("error");
			expect(session.getLastAssistantMessage()?.errorMessage).toContain("HTTP 429");
		}
		if (scenario === "tool-progress") expect(tools).toBe(1);
	});
}
