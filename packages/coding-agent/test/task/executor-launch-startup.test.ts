import { afterEach, expect, it, vi } from "bun:test";
import {
	AuthStorage,
	clearCustomApis,
	registerCustomApi,
	type Api,
	type Context,
	type Model,
	type ModelSpec,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { createSessionDefaults } from "../helpers/session-defaults";

afterEach(() => {
	vi.restoreAllMocks();
	clearCustomApis();
});

it("overlaps registry refresh with session-file opening and session setup", async () => {
	using tempDir = TempDir.createSync("pi-task-launch-");
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	try {
		const refreshGate = Promise.withResolvers<void>();
		vi.spyOn(ModelRegistry.prototype, "refresh").mockImplementation(() => refreshGate.promise);
		const openGate = Promise.withResolvers<SessionManager>();
		const openStarted = Promise.withResolvers<void>();
		const openSpy = vi.spyOn(SessionManager, "open").mockImplementation(() => {
			openStarted.resolve();
			return openGate.promise;
		});

		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const yieldEnd = {
			type: "tool_execution_end",
			toolCallId: "yield",
			toolName: "yield",
			result: { content: [], details: { status: "success", data: { ok: true } } },
			isError: false,
		} as AgentSessionEvent;
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const appendSessionInit = vi.spyOn(sessionManager, "appendSessionInit");
		const session = {
			...createSessionDefaults(),
			state: { messages: [] },
			agent: { state: { systemPrompt: ["test"] } },
			model: undefined,
			extensionRunner: undefined,
			sessionManager,
			getActiveToolNames: () => ["yield"],
			getEnabledToolNames: () => ["yield"],
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				listeners.push(listener);
				return () => {};
			},
			prompt: async () => {
				for (const listener of listeners) listener(yieldEnd);
				return true;
			},
		} as unknown as AgentSession;
		const sessionCreated = Promise.withResolvers<void>();
		const createSpy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			sessionCreated.resolve();
			return {
				session,
				extensionsResult: { extensions: [], errors: [], runtime: new ExtensionRuntime() },
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			};
		});

		const run = runSubprocess({
			cwd: tempDir.path(),
			artifactsDir: tempDir.path(),
			agent: { name: "task", description: "test", systemPrompt: "test", source: "bundled" },
			task: "test",
			index: 0,
			id: "task-launch-overlap",
			authStorage,
			enableLsp: false,
			enableIrc: false,
			invokedAt: 100_000,
			noContextFiles: true,
		});
		await openStarted.promise;
		expect(openSpy).toHaveBeenCalledTimes(1);
		expect(createSpy).not.toHaveBeenCalled();

		// Session setup proceeds while the registry refresh is still pending.
		openGate.resolve(sessionManager);
		await sessionCreated.promise;
		refreshGate.resolve();
		expect((await run).exitCode).toBe(0);
		expect(appendSessionInit).toHaveBeenCalledWith(
			expect.objectContaining({ assignmentStartedAt: 100_000, noContextFiles: true }),
		);
	} finally {
		await authStorage.close();
	}
});

it("applies async subagent provider transforms after SDK date/cwd shaping", async () => {
	using tempDir = TempDir.createSync("@pi-task-provider-context-");
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	try {
		const api = "test-subagent-provider-context";
		const providerContexts: Context[] = [];
		const transformInputs: Context[] = [];
		registerCustomApi(api, (_model, context) => {
			providerContexts.push(context);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message = createAssistantMessage("ok");
				stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		});
		const model = buildModel({
			id: "subagent-provider-context",
			name: "Subagent provider context",
			api,
			provider: "managed-primary",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionOptions: CreateAgentSessionOptions = {
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
			transformProviderContext: async context => {
				transformInputs.push(context);
				await Promise.resolve();
				return context;
			},
		};
		const { session } = await sdkModule.createAgentSession(sessionOptions);
		try {
			const persistedNote = {
				role: "developer" as const,
				content:
					"12:34 · elapsed 0m in this attempt. Your role's time budget applies: past it, stop at the next checkable point and return what is done with its receipt.",
				timestamp: Date.now(),
			};
			session.agent.appendMessage(persistedNote);
			session.sessionManager.appendMessage(persistedNote);
			await session.sendUserMessage("first");
			expect(transformInputs).toHaveLength(1);
			expect(transformInputs[0]!.messages[0]!.role).toBe("developer");
			expect(transformInputs[0]!.messages[1]!.role).toBe("user");
			expect(providerContexts).toHaveLength(1);
			expect(providerContexts[0]!.messages).toEqual(transformInputs[0]!.messages);
			expect(
				providerContexts[0]!.messages.some(
					message => message.role === "developer" && message.content === persistedNote.content,
				),
			).toBe(true);
			const userContent = providerContexts[0]!.messages.find(message => message.role === "user")?.content;
			expect(typeof userContent === "string" ? userContent : JSON.stringify(userContent)).toContain(
				"<system-reminder>",
			);
			await session.sendUserMessage("second");
			expect(providerContexts).toHaveLength(2);
			expect(providerContexts[1]!.messages).toEqual(transformInputs[1]!.messages);
			expect(
				providerContexts[1]!.messages.filter(
					message => message.role === "developer" && message.content === persistedNote.content,
				),
			).toHaveLength(1);
			const { session: root } = await sdkModule.createAgentSession({
				...sessionOptions,
				sessionManager: SessionManager.inMemory(tempDir.path()),
				taskDepth: 0,
				agentId: undefined,
				transformProviderContext: undefined,
			});
			try {
				await root.sendUserMessage("root request");
				expect(providerContexts).toHaveLength(3);
				expect(JSON.stringify(providerContexts[2]!.messages)).not.toContain("elapsed");
			} finally {
				await root.dispose();
			}
		} finally {
			await session.dispose();
		}
	} finally {
		await authStorage.close();
	}
});
