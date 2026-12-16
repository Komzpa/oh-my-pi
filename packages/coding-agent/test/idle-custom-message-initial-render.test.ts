/**
 * An idle `display: true` custom append must appear in the interactive transcript
 * exactly once, whether it lands before, during, or after the initial transcript
 * render. Drives the real AgentSession, UiHelpers.renderInitialMessages, and
 * EventController together: EventController defers pre-render custom paints to
 * the replay, so the append is lost if the replay misses its entry and duplicated
 * if the preserved-chat replay also carries a live paint.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createRestartQueueController } from "@oh-my-pi/pi-coding-agent/task/restart-queue";
import { jsx } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

const IDLE_NOTICE = "IDLE_EXTENSION_NOTICE";

let tempDir: TempDir;
let authStorage: AuthStorage;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

beforeEach(async () => {
	tempDir = TempDir.createSync("pi-idle-initial-render-");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorage.keys.setRuntime("openai", "openai-test-key");
});

afterEach(() => {
	vi.restoreAllMocks();
	authStorage.close();
	tempDir.removeSync();
});

function createInteractiveTranscript(history: Message[] = [], durable = false) {
	let streamCalls = 0;
	const sessionManager = durable
		? SessionManager.create(tempDir.path(), tempDir.path())
		: SessionManager.inMemory(tempDir.path());
	for (const message of history) sessionManager.appendMessage(message);
	const model = createMockModel({ provider: "openai", id: "gpt-test" }).model;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: history },
		convertToLlm,
		streamFn: () => {
			streamCalls++;
			return new AssistantMessageEventStream();
		},
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"todo.enabled": false,
	});
	settings.setModelRole("default", `${model.provider}/${model.id}`);
	const created = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: new ModelRegistry(authStorage),
		toolRegistry: new Map(),
	});
	const ctx = createInteractiveModeContext({
		session: created,
		sessionManager,
		initialChatRendered: false,
		setToolUIContext: vi.fn(),
		syncComposerShape: vi.fn(),
		syncExtensionLinks: vi.fn(),
	});
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.renderSessionContext = helpers.renderSessionContext.bind(helpers);
	ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
	ctx.renderInitialMessages = helpers.renderInitialMessages.bind(helpers);
	const controller = new EventController(ctx);
	ctx.eventController = controller;
	created.subscribe(event => controller.handleEvent(event));
	ctx.present(() => jsx("text", { spans: [{ t: "WELCOME_BANNER" }] }));
	return {
		ctx,
		streamCalls: () => streamCalls,
		session: created,
		created,
		[Symbol.asyncDispose]: () => created.dispose(),
		sendIdleDisplay: (body: string) =>
			created.sendCustomMessage(
				{
					customType: "idle-status",
					content: body,
					display: true,
					attribution: "agent",
				},
				{ triggerTurn: false },
			),
		copiesOf: (text: string) => renderTranscript(ctx).filter(line => line.includes(text)).length,
	};
}

describe("idle display messages during initial transcript render", () => {
	it("renders a supplied runtime snapshot without opening or reconstructing a view journal", async () => {
		await using h = createInteractiveTranscript();
		const { ctx, created: current, copiesOf } = h;
		const context = current.buildTranscriptSessionContext();
		context.messages = [{ role: "user", content: "REMOTE_OWNER_SCREEN_🐈", timestamp: 1 }];
		const snapshot = {
			sessionId: current.sessionId,
			context,
			streamMessage: null,
			pendingToolCallIds: [],
			isStreaming: false,
			entryCount: 1,
			compactionCount: 0,
		};
		const helpers = new UiHelpers(ctx, { capture: async () => structuredClone(snapshot) });
		using rebuild = spyOn(current, "buildTranscriptSessionContext").mockImplementation(() => {
			throw new Error("frontend reconstructed the runtime transcript");
		});
		using journal = spyOn(current.sessionManager, "getEntries").mockImplementation(() => {
			throw new Error("frontend read its local journal instead of the owner snapshot");
		});
		await helpers.renderInitialMessages();
		expect(copiesOf("REMOTE_OWNER_SCREEN_🐈")).toBe(1);
		expect(rebuild).not.toHaveBeenCalled();
		expect(journal).not.toHaveBeenCalled();
	});

	it("paints an external idle restart without input and preserves the partial draft for its successor", async () => {
		await using h = createInteractiveTranscript([], true);
		const { ctx, created: current, copiesOf, streamCalls } = h;
		await ctx.renderInitialMessages({ preserveExistingChat: true });
		const draft = "unfinished question — ещё печатаю";
		ctx.composer.setText(draft);
		const identity = { instanceId: "idle-instance", sessionId: current.sessionManager.getSessionId(), generation: 0 };
		const restarted = Promise.withResolvers<void>();
		let restarts = 0;
		let queuedCopiesBeforeRestart = 0;
		const controller = createRestartQueueController({
			session: current,
			identity: () => identity,
			restart: async () => {
				restarts++;
				queuedCopiesBeforeRestart = copiesOf("Restart queued");
				await current.sessionManager.saveDraft(ctx.composer.text());
				restarted.resolve();
			},
		});
		try {
			const accepted = await controller.handle({ identity, op: "request", requestId: "external-idle" });
			expect(accepted.request?.state).toBe("queued");
			// No editor key, submission or model turn occurs between the external request and restart.
			await restarted.promise;
			expect(restarts).toBe(1);
			expect(queuedCopiesBeforeRestart).toBe(1);
			expect(ctx.composer.text()).toBe(draft);
			expect(streamCalls()).toBe(0);
			await controller.handle({ identity, op: "request", requestId: "external-idle" });
			expect(restarts).toBe(1);
			const file = current.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected durable checkpoint");
			await current.dispose();
			const successor = await SessionManager.open(file, tempDir.path(), undefined, { suppressBreadcrumb: true });
			try {
				expect(await successor.consumeDraft()).toBe(draft);
				expect(await successor.consumeDraft()).toBeNull();
				expect(
					successor.getEntries().filter(entry => entry.type === "message" && entry.message.role === "user"),
				).toHaveLength(0);
			} finally {
				await successor.close();
			}
		} finally {
			controller.dispose();
		}
	});

	it.each(["before", "after"])("paints exactly once when sent %s initial render", async timing => {
		await using h = createInteractiveTranscript();
		if (timing === "before") await h.sendIdleDisplay("NOTICE");
		await h.ctx.renderInitialMessages({ preserveExistingChat: true });
		if (timing === "after") await h.sendIdleDisplay("NOTICE");
		expect(h.copiesOf("NOTICE")).toBe(1);
		expect(h.copiesOf("WELCOME_BANNER")).toBe(1);
	});

	it.each([0, 1, 2, 3, 4, 5])("replays a message landing as the final pass ends (offset %s)", async offset => {
		await using h = createInteractiveTranscript();
		const render = h.ctx.renderSessionContextIncrementally;
		let sent: Promise<boolean> | undefined;
		h.ctx.renderSessionContextIncrementally = async (...args) => {
			await render(...args);
			if (sent) return;
			sent = h.sendIdleDisplay("FINAL_PASS_BODY");
			for (let tick = 0; tick < offset; tick++) await Promise.resolve();
		};
		await h.ctx.renderInitialMessages({ preserveExistingChat: true });
		await sent;
		expect(h.copiesOf("FINAL_PASS_BODY")).toBe(1);
	});
});

it.each([true, false])("keeps existing transcript blocks when an extension sends display:%s", async display => {
	await using h = createInteractiveTranscript([
		{ role: "user", content: "FIRST_PROMPT", timestamp: 1 },
		{
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } }],
			stopReason: "toolUse",
		},
		{
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "hi" }],
			isError: false,
			timestamp: 3,
		},
		createAssistantMessage("FINAL_REPLY"),
	]);
	const { ctx, created } = h;
	let actions: ExtensionActions | undefined;
	const fakeRunner = {
		initialize: (a: ExtensionActions) => {
			actions = a;
		},
		onError: () => {},
		emit: async () => undefined,
		hasHandlers: () => false,
		setToolApprovalPreviewWaiter: () => () => {},
		getMessageRenderer: () => undefined,
		getAssistantThinkingRenderers: () => undefined,
		getAssistantTextRenderers: () => [],
		getComposerShapes: () => [],
	};
	Object.defineProperty(created, "extensionRunner", {
		value: fakeRunner,
		configurable: true,
	});

	const rebuild = vi.fn();
	ctx.rebuildChatFromMessages = rebuild;
	await new ExtensionUiController(ctx).initHooksAndCustomTools();
	await ctx.renderInitialMessages({ preserveExistingChat: true });
	const before = [...ctx.shell.transcript.blocks()];
	expect(before.some(block => ctx.transcriptEntry(block)?.kind === "tool")).toBe(true);

	const send = vi.spyOn(created, "sendCustomMessage");
	actions!.sendMessage(
		{ customType: "example.notice", content: IDLE_NOTICE, display, attribution: "agent" },
		{ deliverAs: "nextTurn", triggerTurn: false },
	);
	// The controller registered its paint continuation before this await.
	await send.mock.results.at(-1)?.value;

	const after = ctx.shell.transcript.blocks();
	expect(rebuild).not.toHaveBeenCalled();
	expect(after).toHaveLength(before.length + Number(display));
	for (const [index, block] of before.entries()) expect(after[index]).toBe(block);
	expect(h.copiesOf(IDLE_NOTICE)).toBe(Number(display));
	if (display) {
		const rendered = renderTranscript(ctx).join("\n");
		expect(rendered.indexOf("FINAL_REPLY")).toBeLessThan(rendered.indexOf(IDLE_NOTICE));
	}
});
