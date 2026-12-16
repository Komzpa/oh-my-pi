import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_SPINNER_INTERVAL_MS } from "@oh-my-pi/pi-coding-agent/config/spinner-interval";
import {
	buildSessionTerminalLabel,
	buildTerminalTitleWithState,
	disposeTerminalTitleState,
	initTerminalTitleState,
	popTerminalTitle,
	setExtensionTerminalTitle,
	setSessionTerminalTitle,
	setTerminalSessionSource,
	setTerminalTitlePrefix,
	setTerminalTitleSpinnerInterval,
	setTerminalTitleSpinnerStyle,
	setTerminalTitleState,
	setTerminalTitleTaskNow,
	type TerminalTitleSpinnerStyle,
	type TerminalTitleState,
} from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import type { VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { setNativeRenderingForTest as setNativeRendering } from "@oh-my-pi/pi-tui";
import { setTerminalHeadless } from "@oh-my-pi/pi-utils";
import { mockWindowsConsoleTitle, type WindowsConsoleTitleMock } from "./terminal-title-test-utils";

const LABEL = "my-project";
// Plain π: window titles render in the OS UI font, so nerd-font glyphs are unusable.
const BRAND = "π";
const WSL = { WSL_DISTRO_NAME: "Ubuntu" };
const VSCODE = { TERM_PROGRAM: "vscode" };

describe("buildTerminalTitleWithState", () => {
	type Platform = NodeJS.Platform | undefined;
	type Style = TerminalTitleSpinnerStyle | undefined;
	// [label, state, frame, enabled, platform, style, env, expected]; `{}` env hides host WSL and VS Code markers.
	it.each<
		[
			string | undefined,
			TerminalTitleState,
			number,
			boolean,
			Platform,
			Style,
			Record<string, string> | undefined,
			string,
		]
	>([
		// The separator between brand and label carries the state: '>' your turn, '!' attention.
		[LABEL, "idle", 0, true, undefined, undefined, undefined, `${BRAND} > ${LABEL}`],
		[LABEL, "attention", 0, true, undefined, undefined, undefined, `${BRAND} ! ${LABEL}`],
		// Working animates spinner frames in the separator slot.
		[LABEL, "working", 0, true, "linux", "braille", {}, `${BRAND} ⠋ ${LABEL}`],
		[LABEL, "working", 1, true, "linux", "braille", {}, `${BRAND} ⠙ ${LABEL}`],
		[LABEL, "working", 0, true, "win32", undefined, {}, `${BRAND} ⠙ ${LABEL}`],
		[LABEL, "working", 1, true, "win32", undefined, {}, `${BRAND} ⠸ ${LABEL}`],
		[LABEL, "working", 0, true, "linux", "dots", {}, `${BRAND} ⠁ ${LABEL}`],
		[LABEL, "working", 1, true, "linux", "dots", {}, `${BRAND} ⠂ ${LABEL}`],
		[LABEL, "working", 0, true, "linux", "line", {}, `${BRAND} - ${LABEL}`],
		[LABEL, "working", 1, true, "linux", "line", {}, `${BRAND} \\ ${LABEL}`],
		[LABEL, "working", 0, true, "linux", "pulse", {}, `${BRAND} ○ ${LABEL}`],
		[LABEL, "working", 4, true, "linux", "pulse", {}, `${BRAND} ● ${LABEL}`],
		[LABEL, "working", 8, true, "linux", "pulse", {}, `${BRAND} ○ ${LABEL}`],
		[LABEL, "working", 0, true, "win32", "dots", {}, `${BRAND} ⠁ ${LABEL}`],
		[LABEL, "working", 0, true, "win32", "pulse", {}, `${BRAND} ○ ${LABEL}`],
		[LABEL, "working", 0, true, "win32", "line", {}, `${BRAND} - ${LABEL}`],
		// Without a label the state stays visible as a trailing separator.
		[undefined, "idle", 0, true, undefined, undefined, undefined, `${BRAND} >`],
		[undefined, "attention", 0, true, undefined, undefined, undefined, `${BRAND} !`],
		[undefined, "working", 0, true, "linux", "braille", {}, `${BRAND} ⠋`],
		[undefined, "working", 1, true, "win32", undefined, {}, `${BRAND} ⠸`],
		// Disabled: the pre-state `π: label` layout regardless of state.
		[LABEL, "working", 3, false, undefined, undefined, undefined, `${BRAND}: ${LABEL}`],
		[LABEL, "idle", 0, false, undefined, undefined, undefined, `${BRAND}: ${LABEL}`],
		[LABEL, "attention", 0, false, undefined, undefined, undefined, `${BRAND}: ${LABEL}`],
		[undefined, "idle", 0, false, undefined, undefined, undefined, BRAND],
		// WSL keeps a static colon regardless of style.
		[LABEL, "working", 0, true, "linux", "braille", WSL, `${BRAND} : ${LABEL}`],
		[LABEL, "working", 1, true, "linux", "dots", WSL, `${BRAND} : ${LABEL}`],
		[undefined, "working", 1, true, "linux", "line", WSL, `${BRAND} :`],
		// VS Code keeps a static colon too.
		[LABEL, "working", 1, true, "linux", "braille", VSCODE, `${BRAND} : ${LABEL}`],
		[LABEL, "working", 1, true, "win32", undefined, VSCODE, `${BRAND} : ${LABEL}`],
		[LABEL, "attention", 0, true, "linux", undefined, VSCODE, `${BRAND} ! ${LABEL}`],
	])("(%p, %s, frame %d, enabled %p, %s, %s) → %#", (label, state, frame, enabled, platform, style, env, expected) => {
		expect(buildTerminalTitleWithState(label, state, frame, enabled, platform, style, env)).toBe(expected);
	});

	it("takes the frame index modulo the frame count", () => {
		const wrapped = buildTerminalTitleWithState(LABEL, "working", 9999, true, "linux", "braille", {});
		expect(wrapped).toMatch(new RegExp(`^${BRAND} \\S ${LABEL}$`));
		expect(wrapped).not.toContain("undefined");
	});
});

/**
 * Make `project` look like a repository root to the shared VCS API, without
 * spawning Git: lookups from the project or anything below it report that root.
 */
function stubProjectRepo(project: string): { mockRestore(): void } {
	const roots = [project, fs.realpathSync(project)];
	return spyOn(vcs, "repo").mockImplementation((dir: string) => {
		const root = roots.find(candidate => dir === candidate || dir.startsWith(`${candidate}${path.sep}`));
		return root === undefined ? null : ({ root: () => root } as unknown as VcsRepo);
	});
}

describe("session label carries the project", () => {
	let scratchDirs: string[] = [];
	let repoStubs: Array<{ mockRestore(): void }> = [];

	afterEach(() => {
		for (const stub of repoStubs) stub.mockRestore();
		repoStubs = [];
		for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
		scratchDirs = [];
	});

	function makeProject(projectName: string): string {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tabtitle-"));
		scratchDirs.push(scratch);
		const project = path.join(scratch, projectName);
		fs.mkdirSync(project, { recursive: true });
		repoStubs.push(stubProjectRepo(project));
		return project;
	}

	function makePlainDir(dirName: string): string {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tabtitle-"));
		scratchDirs.push(scratch);
		const dir = path.join(scratch, dirName);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	}

	it("puts the project first in the label", () => {
		const project = makeProject("demo-repo");
		expect(buildSessionTerminalLabel("Fix the build", project)).toBe("demo-repo · Fix the build");
		expect(buildTerminalTitleWithState(buildSessionTerminalLabel("Fix the build", project), "idle", 0, true)).toBe(
			`${BRAND} > demo-repo · Fix the build`,
		);
	});

	it("keeps the project inside a 25-character truncation", () => {
		const project = makeProject("demo-repo");
		const label = buildSessionTerminalLabel("Investigate the flaky upstream job", project);
		expect(label!.slice(0, 25).startsWith("demo-repo")).toBe(true);
	});

	it("keeps the task half at about forty characters", () => {
		const project = makeProject("demo-repo");
		const label = buildSessionTerminalLabel("a".repeat(60), project);
		expect(label?.startsWith("demo-repo · ")).toBe(true);
		expect(label?.endsWith("…")).toBe(true);
		expect(label!.slice("demo-repo · ".length).length).toBeLessThanOrEqual(40);
	});

	it("uses the session name alone when there is no cwd", () => {
		expect(buildSessionTerminalLabel("my-session", undefined)).toBe("my-session");
	});

	it("falls back to the directory name when there is no session name", () => {
		// The VCS lookup is stubbed to "no repository": a scratch dir under /tmp may
		// have its own `.git` uphill on some machines. The cwd stays real.
		const repoSpy = spyOn(vcs, "repo").mockReturnValue(null);
		try {
			expect(buildSessionTerminalLabel(undefined, makePlainDir("lonely-dir"))).toBe("lonely-dir");
		} finally {
			repoSpy.mockRestore();
		}
	});

	it("resolves the project from a subdirectory of the repo root", () => {
		const project = makeProject("demo-repo");
		const nested = path.join(project, "sub", "dir");
		fs.mkdirSync(nested, { recursive: true });
		expect(buildSessionTerminalLabel("Deep fix", nested)).toBe("demo-repo · Deep fix");
	});

	it("takes the project from whatever root the shared VCS API reports (Jujutsu included)", () => {
		const plain = makePlainDir("nested-cwd");
		const repoSpy = spyOn(vcs, "repo").mockReturnValue({ root: () => "/work/jj-project" } as unknown as VcsRepo);
		try {
			expect(buildSessionTerminalLabel("Deep fix", plain)).toBe("jj-project · Deep fix");
		} finally {
			repoSpy.mockRestore();
		}
	});

	it("resolves the project through a symlinked cwd", () => {
		const project = makeProject("demo-repo");
		const link = path.join(path.dirname(project), "linked-dir");
		fs.symlinkSync(project, link);
		expect(buildSessionTerminalLabel("Deep fix", link)).toBe("demo-repo · Deep fix");
	});

	it("uses the discovered project even when the cwd does not exist", () => {
		const project = makeProject("demo-repo");
		expect(buildSessionTerminalLabel("Fix", path.join(project, "never-created"))).toBe("demo-repo · Fix");
	});

	it("revalidates the project when a nearer repository appears or disappears", () => {
		const cwd = makePlainDir("new");
		let root: string | undefined = "/work/outer";
		const repoSpy = spyOn(vcs, "repo").mockImplementation(() =>
			root ? ({ root: () => root } as unknown as VcsRepo) : null,
		);
		try {
			expect(buildSessionTerminalLabel("Fix", cwd)).toBe("outer · Fix");
			root = cwd;
			expect(buildSessionTerminalLabel("Fix", cwd)).toBe("new · Fix");
			root = undefined;
			expect(buildSessionTerminalLabel("Fix", cwd)).toBe("new · Fix");
			root = "/work/restored";
			expect(buildSessionTerminalLabel("Fix", cwd)).toBe("restored · Fix");
		} finally {
			repoSpy.mockRestore();
		}
	});

	it("uses only the basename for a remote cwd, even one that exists locally", () => {
		// A collab guest echoing the host's cwd must not walk the local filesystem:
		// here the "remote" path is a real local repo, and still only its last
		// segment is used, not the repo root above it.
		const project = makeProject("demo-repo");
		const nested = path.join(project, "sub");
		fs.mkdirSync(nested);
		expect(buildSessionTerminalLabel("Fix thing", nested, undefined, true)).toBe("sub · Fix thing");
	});

	it("parses a Windows host cwd on any guest platform", () => {
		expect(buildSessionTerminalLabel("Fix thing", "C:\\work\\repo", undefined, true)).toBe("repo · Fix thing");
		expect(buildSessionTerminalLabel(undefined, "C:\\work\\repo\\", undefined, true)).toBe("repo");
		expect(buildSessionTerminalLabel("Fix thing", "/home/host/my-tool", undefined, true)).toBe("my-tool · Fix thing");
	});

	it("never truncates the project, even when the session name is exactly the project", () => {
		const longName = "a-very-long-repository-name-that-exceeds-forty-columns-by-far";
		const project = makeProject(longName);
		expect(buildSessionTerminalLabel(longName, project)).toBe(longName);
		expect(buildSessionTerminalLabel(`${longName} · ${"x".repeat(60)}`, project)).toBe(
			`${longName} · ${"x".repeat(39)}…`,
		);
	});

	it("caps a de-duplicated overlong task by display width", () => {
		const project = makeProject("demo-repo");
		const label = buildSessionTerminalLabel(`demo-repo · ${"漢".repeat(40)}`, project)!;
		expect(label.startsWith("demo-repo · ")).toBe(true);
		expect(Bun.stringWidth(label.slice("demo-repo · ".length))).toBeLessThanOrEqual(40);
	});

	it("falls back to the directory name outside a repo", () => {
		// Same stub as above: pin the true no-repo branch.
		const repoSpy = spyOn(vcs, "repo").mockReturnValue(null);
		try {
			expect(buildSessionTerminalLabel("Fix thing", makePlainDir("lonely"))).toBe("lonely · Fix thing");
		} finally {
			repoSpy.mockRestore();
		}
	});

	it("keeps the project across a rename", () => {
		const project = makeProject("demo-repo");
		expect(buildSessionTerminalLabel("Topic A", project)).toBe("demo-repo · Topic A");
		expect(buildSessionTerminalLabel("Topic B", project)).toBe("demo-repo · Topic B");
	});

	it("shows the in-progress todo row as the task half", () => {
		const project = makeProject("demo-repo");
		expect(buildSessionTerminalLabel("Topic A", project, "Collect statistics")).toBe(
			"demo-repo · Collect statistics",
		);
	});

	it("does not duplicate the project when the session name already carries it", () => {
		const project = makeProject("demo-repo");
		expect(buildSessionTerminalLabel("demo-repo · Something", project)).toBe("demo-repo · Something");
		expect(buildSessionTerminalLabel("demo-repo", project)).toBe("demo-repo");
	});
});

describe("label tracks what the session is doing now", () => {
	let scratchDirs: string[] = [];
	let writes: string[] = [];
	let repoStubs: Array<{ mockRestore(): void }> = [];
	let stdoutSpy: { mockRestore(): void } | undefined;
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;

	function makeProject(projectName: string): string {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tabtitle-"));
		scratchDirs.push(scratch);
		const project = path.join(scratch, projectName);
		fs.mkdirSync(project, { recursive: true });
		repoStubs.push(stubProjectRepo(project));
		return project;
	}

	function lastTitle(): string | undefined {
		vi.advanceTimersByTime(1000);
		return writes
			.map(payload => /\x1b\]0;([\s\S]*?)\x07/.exec(payload)?.[1])
			.filter((t): t is string => t !== undefined)
			.at(-1);
	}

	beforeEach(() => {
		vi.useFakeTimers();
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		writes = [];
		stdoutSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array));
			return true;
		});
		initTerminalTitleState();
		setTerminalTitleSpinnerStyle("braille");
		setTerminalTitleState("idle");
	});

	afterEach(() => {
		setTerminalTitleTaskNow(undefined);
		disposeTerminalTitleState();
		vi.useRealTimers();
		stdoutSpy?.mockRestore();
		stdoutSpy = undefined;
		for (const stub of repoStubs) stub.mockRestore();
		repoStubs = [];
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		setTerminalHeadless(prevHeadless);
		for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
		scratchDirs = [];
	});

	it("moves the OSC title to the in-progress todo row and back", () => {
		const project = makeProject("demo-repo");
		setSessionTerminalTitle("Topic A", project);
		expect(lastTitle()).toBe(`${BRAND} > demo-repo · Topic A`);
		setTerminalTitleTaskNow("Collect statistics");
		expect(lastTitle()).toBe(`${BRAND} > demo-repo · Collect statistics`);
		setTerminalTitleTaskNow(undefined);
		expect(lastTitle()).toBe(`${BRAND} > demo-repo · Topic A`);
	});

	it("refreshes the OSC project after native repository discovery changes at the same cwd", () => {
		const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tabtitle-native-"));
		scratchDirs.push(scratch);
		const outer = path.join(scratch, "outer");
		const inner = path.join(outer, "new");
		fs.mkdirSync(inner, { recursive: true });
		const initialize = (dir: string): void => {
			fs.mkdirSync(path.join(dir, ".git", "objects"), { recursive: true });
			fs.mkdirSync(path.join(dir, ".git", "refs", "heads"), { recursive: true });
			fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
			fs.writeFileSync(path.join(dir, ".git", "config"), "[core]\nrepositoryformatversion = 0\nbare = false\n");
		};
		// Own the parent repo as well: TMPDIR may itself be inside a checkout.
		initialize(scratch);
		initialize(outer);
		setSessionTerminalTitle("Fix", inner);
		expect(lastTitle()).toBe(`${BRAND} > outer · Fix`);
		initialize(inner);
		setTerminalTitleTaskNow("New task");
		expect(lastTitle()).toBe(`${BRAND} > new · New task`);
		fs.rmSync(path.join(inner, ".git"), { recursive: true });
		setTerminalTitleTaskNow(undefined);
		expect(lastTitle()).toBe(`${BRAND} > outer · Fix`);
		fs.rmSync(path.join(outer, ".git"), { recursive: true });
		setSessionTerminalTitle("Plain", inner);
		expect(lastTitle()).toBe(`${BRAND} > ${path.basename(scratch)} · Plain`);
	});

	it("composes the task half against the focused session, then returns to the main one", () => {
		const main = makeProject("main-repo");
		const worker = makeProject("worker-tree");
		setSessionTerminalTitle("Main topic", main);
		setTerminalTitleTaskNow("Worker step", { sessionName: "Worker topic", cwd: worker });
		expect(lastTitle()).toBe(`${BRAND} > worker-tree · Worker step`);
		// Clearing the focused session's task falls back to that session, not the main one.
		setTerminalTitleTaskNow(undefined, { sessionName: "Worker topic", cwd: worker });
		expect(lastTitle()).toBe(`${BRAND} > worker-tree · Worker topic`);
		setTerminalTitleTaskNow("Main step", { sessionName: "Main topic", cwd: main });
		expect(lastTitle()).toBe(`${BRAND} > main-repo · Main step`);
	});

	it("keeps startup todos pending until the terminal is claimed and the project is supplied", () => {
		const project = makeProject("startup-repo");
		setSessionTerminalTitle(undefined);
		disposeTerminalTitleState();
		writes = [];
		setTerminalTitleTaskNow("Initial title task");
		expect(lastTitle()).toBeUndefined();
		initTerminalTitleState();
		setTerminalTitleState("idle");
		expect(lastTitle()?.includes("Initial title task") ?? false).toBe(false);
		setSessionTerminalTitle("Session card", project);
		expect(lastTitle()).toBe(`${BRAND} > startup-repo · Initial title task`);
		setTerminalTitleTaskNow(undefined);
	});

	it("keeps the project in the OSC title when the session is renamed", () => {
		const project = makeProject("demo-repo");
		setSessionTerminalTitle("Topic A", project);
		setSessionTerminalTitle("Topic B", project);
		expect(lastTitle()).toBe(`${BRAND} > demo-repo · Topic B`);
	});

	it("a remote collab cwd keeps its host-side name across task updates", () => {
		setSessionTerminalTitle("Topic A", "C:\\work\\host-repo", { remoteCwd: true });
		expect(lastTitle()).toBe(`${BRAND} > host-repo · Topic A`);
		setTerminalTitleTaskNow("Do it");
		expect(lastTitle()).toBe(`${BRAND} > host-repo · Do it`);
		setTerminalTitleTaskNow(undefined);
		setSessionTerminalTitle(undefined);
	});

	it("carries the composed label into the native TSP title", () => {
		const project = makeProject("demo-repo");
		try {
			setNativeRendering(true);
			setSessionTerminalTitle("Topic A", project);
			expect(lastTitle()).toBe("demo-repo · Topic A");
		} finally {
			setNativeRendering(false);
		}
	});
});

/** Titles observed through either sink (OSC writes plus the native title mock). */
function observedTitles(writes: string[], windowsTitleMock: WindowsConsoleTitleMock | undefined): string[] {
	const osc = writes
		.map(payload => /\x1b\]0;([\s\S]*?)\x07/.exec(payload)?.[1])
		.filter((t): t is string => t !== undefined);
	return [...osc, ...(windowsTitleMock?.titles ?? [])];
}

function resetObserved(writes: string[], windowsTitleMock: WindowsConsoleTitleMock | undefined): void {
	writes.length = 0;
	if (windowsTitleMock) windowsTitleMock.titles.length = 0;
}

// Shutdown-leak regression (PR #4451): the `working` spinner's interval re-emits the title as
// an OSC-0 write on every tick; left running past teardown, a tick lands in the parent shell's
// tab after its title was restored. Pinned at the observable sink (`process.stdout.write` plus
// the native Windows title), with headless mode off, a forced TTY, and fake timers.
describe("disposeTerminalTitleState", () => {
	function advanceTitleTime(ms: number): void {
		vi.advanceTimersByTime(ms);
	}
	let writes: string[] = [];
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;
	let windowsTitleMock: WindowsConsoleTitleMock;
	// WSL and VS Code keep the working title static; hide the host's markers so the spinner ticks.
	const wslEnvKeys = ["WSL_DISTRO_NAME", "WSL_INTEROP", "TERM_PROGRAM", "VSCODE_PID"] as const;
	let savedWslEnv: Record<string, string | undefined> = {};

	/** Titles observed through either sink (OSC writes plus the native title mock). */
	const titles = () => [
		...writes.map(payload => /\x1b\]0;([\s\S]*?)\x07/.exec(payload)?.[1]).filter((t): t is string => t !== undefined),
		...windowsTitleMock.titles,
	];
	const reset = () => {
		writes.length = 0;
		windowsTitleMock.titles.length = 0;
	};
	/** Titles emitted while the clock advances by `ms`. */
	const ticked = (ms: number) => {
		reset();
		vi.advanceTimersByTime(ms);
		return titles();
	};

	beforeEach(() => {
		vi.useFakeTimers();
		savedWslEnv = Object.fromEntries(wslEnvKeys.map(key => [key, Bun.env[key]]));
		for (const key of wslEnvKeys) delete Bun.env[key];
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		windowsTitleMock = mockWindowsConsoleTitle();
		windowsTitleMock.succeeds = true;
		writes = [];
		spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array));
			return true;
		});
		// A known state from the public API: the UI owns the terminal (the previous teardown
		// latched it off), a fresh session base, run state idle.
		initTerminalTitleState();
		setTerminalTitleSpinnerStyle("braille");
		setTerminalTitleSpinnerInterval(DEFAULT_SPINNER_INTERVAL_MS);
		setTerminalTitlePrefix("");
		setSessionTerminalTitle("my-project");
		setTerminalTitleState("idle");
		advanceTitleTime(1000);
		advanceTitleTime(1000);
		reset();
		resetObserved(writes, windowsTitleMock);
	});

	afterEach(() => {
		// A started interval must never leak between tests.
		disposeTerminalTitleState();
		spyOn(process.stdout, "write").mockRestore();
		windowsTitleMock.restore();
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		setTerminalHeadless(prevHeadless);
		vi.useRealTimers();
		for (const key of wslEnvKeys) {
			const value = savedWslEnv[key];
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	it("stops the spinner so no further OSC-title write fires on a tick after dispose", () => {
		setTerminalTitleState("working");
		// Control: the live interval does write, so the silence after dispose is meaningful.
		expect(ticked(1000).length).toBeGreaterThan(0);
		disposeTerminalTitleState();
		expect(ticked(4000)).toEqual([]);
	});

	it("latches: a direct setTerminalTitle after dispose cannot write the shell's tab", () => {
		resetObserved(writes, windowsTitleMock);
		setExtensionTerminalTitle("live write");
		advanceTitleTime(1000);
		expect(observedTitles(writes, windowsTitleMock).length).toBeGreaterThan(0);

		disposeTerminalTitleState();

		resetObserved(writes, windowsTitleMock);
		setExtensionTerminalTitle("after teardown");
		expect(observedTitles(writes, windowsTitleMock)).toEqual([]);

		initTerminalTitleState();
		resetObserved(writes, windowsTitleMock);
		setExtensionTerminalTitle("owned again");
		advanceTitleTime(1000);
		expect(observedTitles(writes, windowsTitleMock).length).toBeGreaterThan(0);
	});

	it("stops the clock under an extension title and resumes on either release path", () => {
		setTerminalTitleState("working");
		for (const release of [() => setExtensionTerminalTitle(""), () => setSessionTerminalTitle("next")]) {
			setExtensionTerminalTitle("owned");
			setTerminalTitleState("working");
			expect(vi.getTimerCount()).toBe(0);
			release();
			expect(ticked(Math.max(1000, DEFAULT_SPINNER_INTERVAL_MS))).toHaveLength(1);
		}
	});

	it.each([
		// `shutdown()` disposes before `stop()` unsubscribes the session, so a live
		// `#handleAgentStart` can still set `working`; dispose is teardown, not a pause.
		{ label: "a run-state change", change: () => setTerminalTitleState("working") },
		// Routine session updates (rename, cwd change, an extension `newSession()` resuming past its
		// `await`) can land after shutdown; only `initTerminalTitleState` releases the latch.
		{ label: "a routine session title update", change: () => setSessionTerminalTitle("late-async-session") },
	])("latches: $label after dispose writes nothing and re-arms no spinner", ({ change }) => {
		setTerminalTitleState("working");
		expect(vi.getTimerCount()).toBe(0);
		disposeTerminalTitleState();
		reset();
		change();
		expect(titles()).toEqual([]);
		// Assert on the timer too: the write latch would hide an interval re-armed past shutdown.
		expect(vi.getTimerCount()).toBe(0);
		expect(ticked(4000)).toEqual([]);
	});

	it("re-emits on ownership release even when the new session's title is unchanged", () => {
		// After `popTerminalTitle()` the runtime does not know what is on screen, so the first
		// post-release write must not be deduped against a pre-dispose title.
		setSessionTerminalTitle("same-session");
		disposeTerminalTitleState();
		reset();
		initTerminalTitleState();
		setSessionTerminalTitle("same-session");
		advanceTitleTime(1000);
		expect(titles().some(title => title.includes("same-session"))).toBe(true);
	});

	it("releases the latch and re-arms a live spinner when the terminal is claimed again", () => {
		// Releasing the flag alone would leave a stopped timer behind `working`: a frozen frame.
		setTerminalTitleState("working");
		disposeTerminalTitleState();
		reset();
		initTerminalTitleState();
		setSessionTerminalTitle("next-session");
		expect(titles().some(title => title.includes("next-session"))).toBe(true);
		expect(ticked(400).length).toBeGreaterThan(0);
	});

	it.each([
		{ style: "line", pattern: /^π [-\\|/] my-project$/ },
		{ style: "pulse", pattern: /^π [○◔◑◕●] my-project$/ },
	])("emits the $style glyph set on live spinner ticks", ({ style, pattern }) => {
		setTerminalTitleSpinnerStyle(style);
		setTerminalTitleState("working");
		const emitted = ticked(400);
		expect(emitted.length).toBeGreaterThan(0);
		for (const title of emitted) expect(title).toMatch(pattern);
	});

	it("falls back to the centered default for an unknown style", () => {
		setTerminalTitleSpinnerStyle("line");
		setTerminalTitleSpinnerStyle("nope");
		setTerminalTitleState("working");
		expect(
			ticked(Math.max(1000, DEFAULT_SPINNER_INTERVAL_MS * 2)).some(
				title => title.includes("⠸") || title.includes("⢰"),
			),
		).toBe(true);
	});

	it("coalesces changing titles to the latest text at one write per second", () => {
		setExtensionTerminalTitle("first");
		resetObserved(writes, windowsTitleMock);
		for (let i = 0; i < 100; i++) setExtensionTerminalTitle(`update ${i}`);
		expect(observedTitles(writes, windowsTitleMock)).toEqual([]);
		advanceTitleTime(999);
		expect(observedTitles(writes, windowsTitleMock)).toEqual([]);
		advanceTitleTime(1);
		expect(observedTitles(writes, windowsTitleMock)).toEqual(["update 99"]);
		resetObserved(writes, windowsTitleMock);
		for (let i = 0; i < 100; i++) setExtensionTerminalTitle("update 99");
		advanceTitleTime(2000);
		expect(observedTitles(writes, windowsTitleMock)).toEqual([]);
		// Returning to the displayed title must cancel an obsolete pending update.
		setExtensionTerminalTitle("temporary");
		setExtensionTerminalTitle("pending");
		setExtensionTerminalTitle("temporary");
		resetObserved(writes, windowsTitleMock);
		advanceTitleTime(1000);
		expect(observedTitles(writes, windowsTitleMock)).toEqual([]);
	});

	it("does not restore an obsolete queued title after the event loop stalls", () => {
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			setExtensionTerminalTitle("first");
			setExtensionTerminalTitle("obsolete");
			// Move wall time without dispatching the already queued timer.
			now += 1500;
			setExtensionTerminalTitle("latest");
			expect(observedTitles(writes, windowsTitleMock).at(-1)).toBe("latest");
			resetObserved(writes, windowsTitleMock);
			now += 2000;
			advanceTitleTime(2000);
			expect(observedTitles(writes, windowsTitleMock)).toEqual([]);
		} finally {
			clock.mockRestore();
		}
	});

	it("ticks at the configured interval, re-arming a live spinner on change", () => {
		setTerminalTitleSpinnerInterval(1000);
		setTerminalTitleState("working");
		advanceTitleTime(1000);
		reset();
		// Nothing before the new period elapses, though the default period passed several times.
		vi.advanceTimersByTime(999);
		expect(titles()).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(titles()).toHaveLength(1);
		vi.advanceTimersByTime(1000);
		expect(titles()).toHaveLength(2);
	});

	it("pins a static ':' working separator and schedules no timer at interval 0", () => {
		setTerminalTitleSpinnerInterval(0);
		reset();
		setTerminalTitleState("working");
		advanceTitleTime(1000);
		expect(titles()).toEqual(["π : my-project"]);
		expect(vi.getTimerCount()).toBe(0);
		expect(ticked(DEFAULT_SPINNER_INTERVAL_MS * 10)).toEqual([]);
		// Other states are unaffected by the static spinner.
		setTerminalTitleState("idle");
		advanceTitleTime(1000);
		expect(titles()).toEqual(["π > my-project"]);
	});

	it("puts the title prefix before the live title but not before an extension's title", () => {
		setTerminalTitlePrefix(" 🔵 ");
		advanceTitleTime(1000);
		expect(titles()).toEqual(["🔵 π > my-project"]);
		reset();
		setTerminalTitleState("working");
		const ticks = ticked(Math.max(1000, DEFAULT_SPINNER_INTERVAL_MS * 2));
		expect(ticks.length).toBeGreaterThan(0);
		for (const title of ticks) expect(title).toMatch(/^🔵 π \S my-project$/);
		reset();
		setExtensionTerminalTitle("owned");
		advanceTitleTime(1000);
		expect(titles()).toEqual(["owned"]);
		reset();
		setSessionTerminalTitle("next");
		setTerminalTitlePrefix("");
		advanceTitleTime(1000);
		expect(titles().at(-1)).toMatch(/^π \S next$/);
	});

	it("clears the title before popping the saved one on shutdown", () => {
		// Without a title stack the pop is ignored, so the clear takes omp's title off; with one,
		// the pop must come last or the clear would wipe the restored title.
		disposeTerminalTitleState();
		popTerminalTitle();
		expect(writes).toEqual(["\x1b]0;\x07\x1b[23;2t"]);
	});

	it("restores the initial Windows console title on teardown and does not overwrite it on pop", () => {
		const originalPlatform = process.platform;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			windowsTitleMock.current = "original-shell-title";
			initTerminalTitleState();
			setSessionTerminalTitle("running-session");
			advanceTitleTime(1000);
			expect(windowsTitleMock.titles).toContain("π > running-session");

			reset();
			// The `InteractiveMode.shutdown()` order: dispose, then pop.
			disposeTerminalTitleState();
			expect(windowsTitleMock.titles.at(-1)).toBe("original-shell-title");
			// ConPTY applies OSC 0 as a console-title set: the clear would blank the restore.
			popTerminalTitle();
			expect(writes).toEqual([]);
			expect(windowsTitleMock.titles.at(-1)).toBe("original-shell-title");
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});
});

// Tern names omp's directory in its composer bar from the OSC 7 omp writes, as
// it does for a shell's prompt; other terminals must not hear it.
describe("reporting the session to Tern", () => {
	const OSC7 = /\x1b\]7;([^\x07]*)\x07/g;
	let writes = "";
	let stdoutSpy: { mockRestore(): void } | undefined;
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;
	let prevTermProgram: string | undefined;

	beforeEach(() => {
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		writes = "";
		stdoutSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array);
			return true;
		});
		initTerminalTitleState();
	});

	afterEach(() => {
		disposeTerminalTitleState();
		stdoutSpy?.mockRestore();
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
		else Bun.env.TERM_PROGRAM = prevTermProgram;
		setTerminalHeadless(prevHeadless);
	});

	it.skipIf(process.platform === "win32")("reports the directory with OSC 7 when it changes", () => {
		let cwd = "/work/my project";
		setTerminalSessionSource({ file: () => undefined, cwd: () => cwd });
		// Retitling in the same directory says nothing new.
		setSessionTerminalTitle("my-project");
		cwd = "/work/other";
		setSessionTerminalTitle("my-project");
		expect([...writes.matchAll(OSC7)].map(match => match[1])).toEqual([
			`file://${os.hostname()}/work/my%20project`,
			`file://${os.hostname()}/work/other`,
		]);
	});

	it("reports nothing to other terminals", () => {
		Bun.env.TERM_PROGRAM = "ghostty";
		setTerminalSessionSource({ file: () => undefined, cwd: () => "/work/other" });
		setSessionTerminalTitle("my-project");
		expect(writes).not.toContain("\x1b]7;");
	});
});
