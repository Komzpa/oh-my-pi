import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type Args, parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { applyStartupCwd } from "@oh-my-pi/pi-coding-agent/cli/startup-cwd";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSessionManager } from "@oh-my-pi/pi-coding-agent/main";
import { listRestartControls } from "@oh-my-pi/pi-coding-agent/restart-control";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ExtensionFormDialogResult, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { cfgGoalContinuationModes } from "@oh-my-pi/pi-coding-agent/goals/settings";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { resolveRestartCmd } from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
import { getProjectDir, postmortem, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";

describe("InteractiveMode restart", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let sessionManager: SessionManager;
	let session: AgentSession | undefined;
	const originalArgv = process.argv;
	let originalProjectDir: string;
	let relaunch: string[] = [];
	let lastRestartErrors: string[] = [];

	beforeEach(async () => {
		initTheme();
		resetSettingsForTest();
		tempDir = TempDir.createSync("omp-restart-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		originalProjectDir = getProjectDir();
		sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "persona sessions"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.argv = originalArgv;
		await session?.dispose();
		session = undefined;
		await sessionManager.close();
		authStorage.close();
		setProjectDir(originalProjectDir);
		tempDir.removeSync();
		resetSettingsForTest();
	});

	/** Persist `sessionManager`'s journal and return its file and id. */
	async function persist(): Promise<{ file: string; id: string }> {
		await sessionManager.ensureOnDisk();
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("expected persisted journal");
		return { file, id: sessionManager.getSessionId() };
	}

	/**
	 * Restart is queue-based: `restart()` files a request that the controller bound by
	 * `init()` executes once the session is idle. Drive the real queue and stop only at
	 * the `process.execve` replacement boundary; teardown and argv production run for real.
	 * Returns `undefined` when no successor was exec'd; `lastRestartErrors` then holds the reasons shown.
	 */
	async function restart(
		argv: string[],
		beforeRestart?: (mode: InteractiveMode) => Promise<void>,
	): Promise<Args | undefined> {
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected bundled model");
		// The agent holds the journal's history, as a resumed session does: /move announces only moves of non-empty sessions.
		const messages = sessionManager.buildSessionContext().messages;
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [], messages } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		const mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		process.argv = [originalArgv[0], originalArgv[1], ...argv];
		await beforeRestart?.(mode);
		const executed = Promise.withResolvers<string[]>();
		vi.spyOn(process, "execve").mockImplementation(((_file: string, args: string[]) => {
			executed.resolve(args);
			// Stand in for a successful exec, which never returns to the caller.
			throw new Error("execve replaced the process");
		}) as never);
		let visibleDuringCleanup = false;
		vi.spyOn(postmortem, "cleanup").mockImplementation(async () => {
			const statuses = await listRestartControls();
			visibleDuringCleanup = statuses.some(
				status =>
					status.identity.sessionId === sessionManager.getSessionId() && status.request?.state === "restarting",
			);
		});
		vi.spyOn(postmortem, "drainStdout").mockResolvedValue();
		vi.spyOn(postmortem, "quit").mockResolvedValue();
		const showError = vi.spyOn(mode, "showError");
		await mode.init();
		await mode.restart();
		const outcome = await Promise.race([executed.promise, Bun.sleep(5_000).then(() => undefined)]);
		if (outcome === undefined) {
			// A refused restart reports the reason to the user instead of exiting.
			lastRestartErrors = showError.mock.calls.map(call => String(call[0]));
			return undefined;
		}
		expect(visibleDuringCleanup).toBe(true);
		relaunch = outcome;
		return parseArgs(outcome.slice(resolveRestartCmd().length));
	}

	/** Open what the restarted process would resume and check it is the journal `file`/`id` with `messages`. */
	async function expectResumes(parsed: Args, { file, id }: { file: string; id: string }, messages: unknown[]) {
		const resumed = await createSessionManager(parsed, tempDir.path(), Settings.isolated());
		if (!resumed) throw new Error("expected resumed journal");
		try {
			expect(resumed.getSessionFile()).toBe(path.resolve(file));
			expect(resumed.getSessionId()).toBe(id);
			expect(resumed.buildSessionContext().messages as unknown[]).toEqual(messages);
		} finally {
			await resumed.close();
		}
	}

	it("resumes an explicitly opened persona journal without rediscovering its ID", async () => {
		sessionManager.appendMessage({ role: "user", content: "initial request", timestamp: 1 });
		sessionManager.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			api: "anthropic-messages",
			content: [{ type: "text", text: "saved answer" }],
			stopReason: "stop",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			timestamp: 2,
		});
		const journal = await persist();
		const transcript = sessionManager.buildSessionContext().messages;
		await sessionManager.close();
		sessionManager = await SessionManager.open(journal.file);
		const parsed = await restart([
			"--session",
			journal.file,
			"--model",
			"anthropic/claude-sonnet-4-5",
			"--append-system-prompt",
			"persona prompt",
			"--skills",
			"/office/skills",
			"-e",
			"/office/extension.ts",
			"--model",
			"openai-codex/gpt-6.1-sol:high",
			"initial request",
		]);
		if (!parsed) throw new Error(`expected replacement command; errors: ${lastRestartErrors.join("; ")}`);
		expect(parsed.model).toBe("openai-codex/gpt-6.1-sol:high");
		expect(parsed.messages).toEqual([]);
		// The journal resumes intact; the only addition is the restart request's own queue notice.
		await expectResumes(parsed, journal, [
			...transcript,
			expect.objectContaining({ role: "custom", customType: "restart-queued" }),
		]);
	});

	it("resumes a journal created in a flag-looking relative directory", async () => {
		using dir = TempDir.createSync(path.join(process.cwd(), "-omp-restart-"));
		const relativeDir = path.basename(dir.path());
		await sessionManager.close();
		sessionManager = SessionManager.create(tempDir.path(), relativeDir);
		sessionManager.appendMessage({ role: "user", content: "saved request", timestamp: 1 });
		const journal = await persist();
		const parsed = await restart(["--model", "anthropic/claude-sonnet-4-5", `--session-dir=${relativeDir}`]);
		if (!parsed) throw new Error(`expected replacement command; errors: ${lastRestartErrors.join("; ")}`);
		await expectResumes(parsed, journal, [
			{ role: "user", content: "saved request", timestamp: 1 },
			expect.objectContaining({ role: "custom", customType: "restart-queued" }),
		]);
	});

	it("materializes a never-written journal with the restart notice and resumes that exact file", async () => {
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("expected allocated journal path");
		expect(await Bun.file(file).exists()).toBe(false);
		const parsed = await restart(["--model", "anthropic/claude-sonnet-4-5", "initial request"]);
		if (!parsed) throw new Error(`expected replacement command; errors: ${lastRestartErrors.join("; ")}`);
		// Queueing the restart writes its notice, so the relaunch has a durable journal to resume
		// and does not replay the original prompt into a fresh session.
		expect(parsed.resume).toBe(file);
		expect(parsed.messages).toEqual([]);
		expect(await Bun.file(file).exists()).toBe(true);
	});

	it("Escape restores the paused goal without scheduling a continuation on the next input wait", async () => {
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected bundled model");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		cfgGoalContinuationModes.set(session.settings, ["interactive"]);
		const goal = await session.goalRuntime.createGoal({ objective: "wait for explicit user direction" });
		const pausedGoal = await session.goalRuntime.pauseGoal();
		if (!pausedGoal) throw new Error("expected a paused goal");
		const askCallId = "escape-paused-goal-ask";
		const html = '<form><label>Continue?<select name="continue"><option>Yes</option></select></label></form>';
		sessionManager.appendMessage({
			role: "toolResult",
			toolName: "ask",
			toolCallId: askCallId,
			content: [{ type: "text", text: "Pending question; reply in this session's chat" }],
			details: { pending: { id: askCallId, html } },
			timestamp: Date.now(),
			isError: false,
		});
		const requestId = "escape-goal-restart";
		for (const state of ["queued", "draining", "checkpointed", "restarting", "completed"] as const) {
			sessionManager.appendCustomEntry("restart_request_transition", {
				version: 1,
				identity: { instanceId: "old", sessionId: sessionManager.getSessionId(), generation: 0 },
				record: {
					version: 1,
					requestId,
					sessionId: sessionManager.getSessionId(),
					state,
					requestedAt: Date.now(),
					updatedAt: Date.now(),
					rootWasRunning: false,
					goalModeBefore: { goalId: goal.goal.id },
				},
			});
		}

		const dialog = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
		const opened = Promise.withResolvers<void>();
		const ui = {
			formDialog: () => {
				opened.resolve();
				return dialog.promise;
			},
		} as unknown as ExtensionUIContext;
		const mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		const scheduledSubmission = vi.spyOn(mode, "startPendingSubmission");
		vi.spyOn(mode, "getToolUIContext").mockReturnValue(ui);

		let firstInput: SubmittedUserInput | undefined;
		let laterInput: SubmittedUserInput | undefined;
		let firstWait: Promise<SubmittedUserInput> | undefined;
		let laterWait: Promise<SubmittedUserInput> | undefined;
		try {
			await mode.init();
			await opened.promise;
			expect(mode.goalModeEnabled).toBe(false);
			firstWait = mode.getUserInput().then(input => {
				firstInput = input;
				return input;
			});
			dialog.resolve(undefined);
			for (let attempt = 0; attempt < 100 && !mode.goalModeEnabled; attempt++) await Bun.sleep(10);
			vi.useFakeTimers();
			expect(mode.goalModeEnabled).toBe(true);
			for (let attempt = 0; attempt < 10; attempt++) await Promise.resolve();
			expect(session.goalRuntime.buildContinuationPrompt()).toBeDefined();
			vi.advanceTimersByTime(900);
			await Promise.resolve();
			expect(scheduledSubmission).not.toHaveBeenCalled();
			expect(firstInput).toBeUndefined();

			mode.onInputCallback?.({ text: "", cancelled: true, started: false });
			await firstWait;
			laterWait = mode.getUserInput().then(input => {
				laterInput = input;
				return input;
			});
			vi.advanceTimersByTime(900);
			await Promise.resolve();
			expect(scheduledSubmission).not.toHaveBeenCalled();
			expect(laterInput).toBeUndefined();
		} finally {
			dialog.resolve(undefined);
			mode.onInputCallback?.({ text: "", cancelled: true, started: false });
			if (firstWait) await firstWait;
			if (laterWait) await laterWait;
			mode.stop();
			vi.useRealTimers();
		}
	});

	it("replaces a relative --cwd with the resolved directory and preserves home launches across restart", async () => {
		const homeDir = path.join(tempDir.path(), "home");
		await fs.mkdir(path.join(homeDir, "tmp"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(homeDir);

		setProjectDir(tempDir.path());
		const launchArgv = ["--cwd", "home", "--model", "anthropic/claude-sonnet-4-5"];
		await applyStartupCwd(parseArgs(launchArgv));
		await sessionManager.close();
		sessionManager = SessionManager.create(getProjectDir(), path.join(tempDir.path(), "home-sessions"));

		const parsed = await restart(launchArgv);
		if (!parsed) throw new Error(`expected replacement command; errors: ${lastRestartErrors.join("; ")}`);
		expect(relaunch.filter(arg => arg === "--cwd" || arg.startsWith("--cwd="))).toEqual(["--cwd"]);
		expect(relaunch[relaunch.indexOf("--cwd") + 1]).toBe(homeDir);
		await applyStartupCwd(parsed);
		expect(parsed.cwd).toBe(homeDir);
		expect(getProjectDir()).toBe(homeDir);
	});

	it.skipIf(process.platform === "win32")(
		"updates --cwd after /move so restart neither fails on a removed startup directory nor jumps back",
		async () => {
			const dirA = path.join(tempDir.path(), "dir-a");
			const dirB = path.join(tempDir.path(), "dir-b");
			const agentDir = path.join(tempDir.path(), "agent");
			await fs.mkdir(dirA, { recursive: true });
			await fs.mkdir(dirB, { recursive: true });

			setProjectDir(tempDir.path());
			const launchArgv = [`--cwd=${dirA}`, "--model", "anthropic/claude-sonnet-4-5"];
			await applyStartupCwd(parseArgs(launchArgv));
			await sessionManager.close();
			sessionManager = SessionManager.create(dirA, SessionManager.getDefaultSessionDir(dirA, agentDir));
			sessionManager.appendMessage({ role: "user", content: "moved session", timestamp: 1 });
			await sessionManager.ensureOnDisk();

			const parsed = await restart(launchArgv, async mode => {
				await fs.rm(dirA, { recursive: true });
				await mode.handleMoveCommand(dirB);
			});
			if (!parsed) throw new Error(`expected replacement command; errors: ${lastRestartErrors.join("; ")}`);

			expect(relaunch).not.toContain(`--cwd=${dirA}`);
			expect(relaunch).not.toContain(dirA);
			expect(relaunch[relaunch.indexOf("--cwd") + 1]).toBe(dirB);
			await applyStartupCwd(parsed);
			expect(parsed.cwd).toBe(dirB);
			expect(getProjectDir()).toBe(dirB);
			const resumed = await createSessionManager(parsed, getProjectDir(), Settings.isolated());
			if (!resumed) throw new Error("expected resumed journal");
			try {
				expect(resumed.getCwd()).toBe(dirB);
				expect(resumed.buildSessionContext().messages).toMatchObject([
					{ role: "user", content: "moved session", timestamp: 1 },
					{ role: "custom", customType: "session-move", details: { fromCwd: dirA, cwd: dirB } },
				]);
			} finally {
				await resumed.close();
			}
		},
	);
});
