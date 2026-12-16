import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// An explicit `toolNames` whitelist would drop force-included tools from the active set, so the SDK must
// re-activate them (mirroring the `yield` invariant), or guidance points at a tool the model cannot call.
describe("createAgentSession force-included tool activation", () => {
	const kit = new LeanSessionKit("pi-autolearn-active-", { keys: ["mock"] });
	afterAll(() => kit[Symbol.asyncDispose]());

	it.each<{
		name: string;
		settings: Record<string, unknown>;
		options: Partial<CreateAgentSessionOptions>;
		active: string[];
		inactive?: string[];
	}>([
		{
			name: "activates manage_skill in a restricted auto-learn session",
			settings: { "autolearn.enabled": true },
			options: { toolNames: ["read"] },
			active: ["read", "manage_skill"],
		},
		{
			name: "omits manage_skill from a restricted session when auto-learn is off",
			settings: {},
			options: { toolNames: ["read"] },
			active: ["read"],
			inactive: ["manage_skill"],
		},
		{
			name: "activates checkpoint with an explicit rewind",
			settings: { "checkpoint.enabled": true },
			options: { toolNames: ["rewind"], requireYieldTool: true },
			active: ["checkpoint", "rewind"],
		},
		{
			name: "activates rewind with an explicit checkpoint in a restricted session",
			settings: { "checkpoint.enabled": true },
			options: { toolNames: ["checkpoint"], requireYieldTool: true, restrictToolNames: true },
			active: ["checkpoint", "rewind"],
		},
	])("$name", async ({ settings, options, active, inactive = [] }) => {
		const names = (await kit.start({ settings: Settings.isolated(settings), ...options })).getActiveToolNames();
		for (const name of active) expect(names).toContain(name);
		for (const name of inactive) expect(names).not.toContain(name);
	});
	it("applies the public provider transform to the private auto-learn request", async () => {
		registerMockApi();
		const fixture = kit.dir.join("capture-hook.txt");
		fs.writeFileSync(fixture, "capture hook fixture");
		const captureContext = Promise.withResolvers<Context>();
		const mock = createMockModel({
			responses: [
				{
					content: Array.from({ length: 5 }, () => ({
						type: "toolCall" as const,
						name: "read",
						arguments: { path: fixture },
					})),
				},
				{ content: ["Primary done"] },
				// The auto-learn capture request: its stream context is the transformed
				// provider context, so the marker below must already be in it.
				context => {
					captureContext.resolve(context);
					return { content: ["Capture done"] };
				},
			],
		});
		const session = await kit.start({
			settings: Settings.isolated({ "autolearn.enabled": true, "autolearn.autoContinue": true }),
			model: mock.model,
			getApiKey: () => "test-key",
			cacheWarming: "off",
			transformProviderContext: context => ({
				...context,
				messages: [
					...context.messages,
					{ role: "developer", content: "SDK capture transform applied", synthetic: true, timestamp: Date.now() },
				],
			}),
		});

		await session.prompt("Read the fixture five times.");
		const transformedCaptureContext = await captureContext.promise;

		expect(JSON.stringify(transformedCaptureContext.messages)).toContain("SDK capture transform applied");
	});

	it("initializes the selected memory backend before an auto-learn session can run", async () => {
		const session = await kit.start({
			settings: Settings.isolated({
				"autolearn.enabled": true,
				"memory.backend": "hindsight",
				"hindsight.apiUrl": "http://127.0.0.1:1",
				"hindsight.mentalModelsEnabled": false,
			}),
			toolNames: ["read"],
		});
		expect(session.getHindsightSessionState()).toBeDefined();
	});
});
