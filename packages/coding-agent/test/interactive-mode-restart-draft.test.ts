import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

const LARGE_PASTE_BODY = Array.from({ length: 12 }, (_, i) => `pasted line ${i + 1}`).join("\n");
const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8DAAMFAEgAd8AP94dw1KAAAAABJRU5ErkJggg==";
const BLUE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//z+IYAASACnkBftnyXzjAAAAAElFTkSuQmCC";

/** Real InteractiveMode, real restart queue; only the `process.execve` boundary is replaced. */
describe("InteractiveMode restart keeps the unsent editor draft", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let sessionManager: SessionManager;
	let sessions: AgentSession[] = [];
	let modes: InteractiveMode[] = [];
	let terms: ModeTerminal[] = [];

	beforeAll(() => initTheme());
	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@omp-restart-draft-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		sessionManager.appendMessage({ role: "user", content: "saved request", timestamp: 1 });
		await sessionManager.ensureOnDisk();
		sessions = [];
		modes = [];
		terms = [];
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const mode of modes) {
			mode.stop();
			await mode.shell.stop();
		}
		for (const term of terms) term.dispose();
		for (const session of sessions) await session.dispose();
		await sessionManager.close();
		authStorage.close();
		tempDir.removeSync();
		resetSettingsForTest();
	});

	function createMode(manager: SessionManager): { mode: InteractiveMode; term: ModeTerminal } {
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected bundled model");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [], messages: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		sessions.push(session);
		const term = createModeTerminal();
		terms.push(term);
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		modes.push(mode);
		return { mode, term };
	}

	/** Attach through the composer's real image-path paste hook, as a dropped or pasted file does. */
	async function attachImage(mode: InteractiveMode, base64: string, name: string): Promise<void> {
		const file = path.join(tempDir.path(), name);
		await Bun.write(file, Buffer.from(base64, "base64"));
		const before = mode.composer.pendingImages.length;
		await mode.handleImagePathPaste(file);
		for (let i = 0; i < 100 && mode.composer.pendingImages.length === before; i++) await Bun.sleep(20);
		if (mode.composer.pendingImages.length === before) throw new Error("image was not attached");
	}

	const imageSummary = (mode: InteractiveMode) =>
		mode.composer.pendingImages.map((image, index) => ({
			mimeType: image.mimeType,
			data: image.data,
			link: mode.composer.pendingImageLinks[index],
		}));

	async function resume(file: string): Promise<{ mode: InteractiveMode; term: ModeTerminal }> {
		const resumedManager = await SessionManager.open(file);
		const created = createMode(resumedManager);
		await created.mode.init({ suppressWelcomeIntro: true });
		return created;
	}

	async function restartFrom(mode: InteractiveMode, beforeRestart?: () => void): Promise<string> {
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("expected durable journal");
		const executed = Promise.withResolvers<string[]>();
		vi.spyOn(process, "execve").mockImplementation(((_file: string, args: string[]) => {
			executed.resolve(args);
			throw new Error("execve replaced the process");
		}) as never);
		vi.spyOn(postmortem, "cleanup").mockResolvedValue();
		vi.spyOn(postmortem, "drainStdout").mockResolvedValue();
		vi.spyOn(postmortem, "quit").mockResolvedValue();
		beforeRestart?.();
		await mode.restart();
		const command = await Promise.race([executed.promise, Bun.sleep(5_000).then(() => undefined)]);
		if (!command) throw new Error("restart did not reach the exec boundary");
		return file;
	}

	it("restores text and mid-text cursor in the resumed editor", async () => {
		const { mode, term } = createMode(sessionManager);
		await mode.init({ suppressWelcomeIntro: true });
		term.type("hello world");
		term.press("left");
		term.press("left");
		term.press("left");
		await term.waitFor(() => mode.composer.text() === "hello world" && mode.composer.cursor() === 8);
		const before = { text: mode.composer.text(), cursor: mode.composer.cursor() };
		expect(before.cursor).toBe(8);

		const file = await restartFrom(mode);
		const { mode: resumed } = await resume(file);

		expect(resumed.composer.text()).toBe(before.text);
	});

	it("restores the collapsed paste payload so submit still expands it", async () => {
		const { mode, term } = createMode(sessionManager);
		await mode.init({ suppressWelcomeIntro: true });
		term.type("ab ");
		term.paste(LARGE_PASTE_BODY);
		term.type("cd");
		term.press("left");
		term.press("left");
		await term.waitFor(() => mode.composer.expandedText().endsWith("cd"));
		await term.settle();
		const before = {
			text: mode.composer.text(),
			cursor: mode.composer.cursor(),
			expanded: mode.composer.expandedText(),
		};
		expect(before.expanded).toContain("pasted line 12");
		expect(before.cursor).toBeLessThan(before.text.length);

		const file = await restartFrom(mode);
		const { mode: resumed } = await resume(file);

		expect(resumed.composer.text()).toBe(before.text);
		expect(resumed.composer.expandedText()).toBe(before.expanded);
	});

	it("keeps keys typed while the restart checkpoint was flushing", async () => {
		const { mode, term } = createMode(sessionManager);
		await mode.init({ suppressWelcomeIntro: true });
		term.type("hello wor");
		await term.waitFor(() => mode.composer.text() === "hello wor");
		const close = sessionManager.close.bind(sessionManager);
		vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			// The user is still typing while the journal flushes after the draft snapshot.
			term.type("ld!");
			await term.waitFor(() => mode.composer.text() === "hello world!");
			await close();
		});

		const file = await restartFrom(mode);
		const { mode: resumed } = await resume(file);

		expect(resumed.composer.text()).toBe("hello world!");
	});

	it("leaves an empty editor empty and writes no draft sidecars", async () => {
		const { mode } = createMode(sessionManager);
		await mode.init({ suppressWelcomeIntro: true });
		const file = await restartFrom(mode);
		const artifacts = sessionManager.getArtifactsDir();
		if (!artifacts) throw new Error("expected artifacts dir");
		expect(await Bun.file(path.join(artifacts, "draft.txt")).exists()).toBe(false);
		expect(await Bun.file(path.join(artifacts, "draft-editor.json")).exists()).toBe(false);
		const { mode: resumed } = await resume(file);
		expect(resumed.composer.text()).toBe("");
	});

	it("does not resurrect a submitted message as a draft", async () => {
		const { mode, term } = createMode(sessionManager);
		await mode.init({ suppressWelcomeIntro: true });
		const [session] = sessions;
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		term.type("already sent");
		term.press("enter");
		await term.waitFor(() => prompt.mock.calls.length > 0 && mode.composer.text() === "");
		expect(mode.composer.text()).toBe("");
		const file = await restartFrom(mode);
		const { mode: resumed } = await resume(file);
		expect(resumed.composer.text()).toBe("");
	});

	it("restores pending images as the same attachments and sends them on submit", async () => {
		const { mode, term } = createMode(sessionManager);
		await mode.init({ suppressWelcomeIntro: true });
		term.type("look ");
		await term.waitFor(() => mode.composer.text() === "look ");
		await attachImage(mode, RED_PNG, "red.png");
		term.type(" and ");
		await term.waitFor(() => mode.composer.text().endsWith(" and "));
		await attachImage(mode, BLUE_PNG, "blue.png");
		term.type(" now");
		await term.waitFor(() => mode.composer.text().endsWith(" now"));
		await term.settle();
		const before = {
			text: mode.composer.text(),
			images: imageSummary(mode),
			expanded: mode.composer.expandedText(),
		};
		expect(before.images).toHaveLength(2);

		const file = await restartFrom(mode);
		const { mode: resumed, term: resumedTerm } = await resume(file);

		expect(resumed.composer.text()).toBe(before.text);
		expect(imageSummary(resumed)).toEqual(before.images);
		expect(resumed.composer.expandedText()).toBe(before.expanded);

		const prompt = vi.spyOn(sessions[sessions.length - 1], "prompt").mockResolvedValue(true);
		resumedTerm.press("enter");
		await resumedTerm.waitFor(() => prompt.mock.calls.length > 0);
		expect(prompt).toHaveBeenCalledTimes(1);
		const [sentText, options] = prompt.mock.calls[0] as [string, { images?: { data: string; mimeType: string }[] }];
		expect(sentText).toBe(before.expanded);
		expect(options.images?.map(image => [image.mimeType, image.data])).toEqual(
			before.images.map(image => [image.mimeType, image.data]),
		);
		const artifacts = sessionManager.getArtifactsDir();
		if (!artifacts) throw new Error("expected artifacts dir");
		for (const name of ["draft.txt", "draft-editor.json", "draft-image-0.b64", "draft-image-1.b64"])
			expect(await Bun.file(path.join(artifacts, name)).exists()).toBe(false);
	});

	it("keeps an image attached while the restart checkpoint was flushing", async () => {
		const { mode, term } = createMode(sessionManager);
		await mode.init({ suppressWelcomeIntro: true });
		term.type("pic ");
		await term.waitFor(() => mode.composer.text() === "pic ");
		const close = sessionManager.close.bind(sessionManager);
		let attached = "";
		vi.spyOn(sessionManager, "close").mockImplementation(async () => {
			await attachImage(mode, RED_PNG, "late.png");
			attached = mode.composer.pendingImages[0].data;
			await close();
		});
		const file = await restartFrom(mode);
		const { mode: resumed } = await resume(file);
		expect(resumed.composer.pendingImages).toHaveLength(1);
		expect(resumed.composer.pendingImages[0].data).toBe(attached);
		expect(attached).not.toBe("");
	});

	it("writes no image files without images and does not restore a submitted message's images", async () => {
		const { mode: noImages, term: noImagesTerm } = createMode(sessionManager);
		await noImages.init({ suppressWelcomeIntro: true });
		noImagesTerm.type("text only");
		await noImagesTerm.waitFor(() => noImages.composer.text() === "text only");
		const firstFile = await restartFrom(noImages);
		const artifacts = sessionManager.getArtifactsDir();
		if (!artifacts) throw new Error("expected artifacts dir");
		expect(await Bun.file(path.join(artifacts, "draft-image-0.b64")).exists()).toBe(false);
		vi.restoreAllMocks();

		sessionManager = await SessionManager.open(firstFile);
		const { mode, term } = createMode(sessionManager);
		await mode.init({ suppressWelcomeIntro: true });
		const session = sessions[sessions.length - 1];
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		term.type("sending ");
		await term.waitFor(() => mode.composer.text().includes("sending "));
		await attachImage(mode, RED_PNG, "sent.png");
		term.press("enter");
		await term.waitFor(() => prompt.mock.calls.length > 0 && mode.composer.pendingImages.length === 0);
		expect(mode.composer.pendingImages).toHaveLength(0);
		const file = await restartFrom(mode);
		expect(await Bun.file(path.join(artifacts, "draft-image-0.b64")).exists()).toBe(false);
		const { mode: resumed } = await resume(file);
		expect(resumed.composer.text()).toBe("");
		expect(resumed.composer.pendingImages).toHaveLength(0);
	});
});
