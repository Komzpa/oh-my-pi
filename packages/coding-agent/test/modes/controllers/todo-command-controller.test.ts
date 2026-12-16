import { afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import { TodoCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/todo-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	sessionContextEntryMetadata,
	type SessionContextEntryMetadata,
} from "@oh-my-pi/pi-coding-agent/session/branch-selection";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TempDir } from "@oh-my-pi/pi-utils";

const WORK: TodoPhase[] = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }];

const dirs: TempDir[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await dir.remove();
});

/** A controller over `phases` whose session cwd is a fresh temp dir. */
function setup(phases: TodoPhase[] = []) {
	const dir = TempDir.createSync("omp-todo-");
	dirs.push(dir);
	const branch: SessionEntry[] = [];
	const sessionManager = {
		appendMessage: vi.fn(),
		appendCustomEntry: (customType: string, data: unknown) => {
			const id = `entry-${branch.length}`;
			branch.push({
				type: "custom",
				id,
				parentId: branch.at(-1)?.id ?? null,
				timestamp: new Date().toISOString(),
				customType,
				data,
			});
			return id;
		},
		getBranch: () => branch,
		getBranchMatching: (predicate: (metadata: SessionContextEntryMetadata) => boolean) =>
			branch.filter(entry => predicate(sessionContextEntryMetadata(entry))),
		getLeafId: () => branch.at(-1)?.id ?? null,
		getCwd: () => dir.path(),
	};
	const session = {
		getTodoPhases: () => phases,
		setTodoPhases: (next: TodoPhase[]) => {
			phases = next;
		},
		sessionManager,
	};
	const ctx = {
		agent: { appendMessage: vi.fn() },
		session,
		viewSession: session,
		sessionManager,
		setTodos: vi.fn(),
		showError: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
	} as unknown as InteractiveModeContext;
	const run = (args: string) => new TodoCommandController(ctx).handleTodoCommand(args);
	/** The reminder text the command appended for the model. */
	const reminder = () => {
		const appendMessage = ctx.agent.appendMessage as unknown as Mock<(message: unknown) => void>;
		expect(appendMessage).toHaveBeenCalledTimes(1);
		return (appendMessage.mock.calls[0][0] as { content: Array<{ text: string }> }).content[0].text;
	};
	return { ctx, dir, run, reminder };
}

describe("TodoCommandController", () => {
	it.each([
		["the default TODO.md under the session cwd", "TODO.md", ""],
		["a quoted path with spaces", "todo file.md", "quoted"],
	])("exports to %s", async (_name, file, quoted) => {
		const { ctx, dir, run } = setup(WORK);
		const target = dir.join(file);
		await run(quoted ? `export "${target}"` : "export");
		expect(await Bun.file(target).text()).toBe("# Work\n- [ ] Ship it\n");
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("imports multiline tasks from an unchanged export", async () => {
		const phases: TodoPhase[] = [
			{
				name: "Work",
				tasks: [
					{ content: "Run tests\nCheck logs", status: "in_progress" },
					{ content: "Record results  \n\n# Output\n  - [x] Example\n\\- Literal backslash", status: "pending" },
				],
			},
			{ name: "Cleanup", tasks: [{ content: "Remove test files", status: "pending" }] },
		];
		const { ctx, run } = setup(phases);
		await run("export");
		await run("import");
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.session.getTodoPhases()).toEqual(phases);
		expect(getLatestTodoPhasesFromEntries(ctx.sessionManager.getBranch())).toEqual(phases);
	});

	it.each([
		["the default TODO.md under the session cwd", "TODO.md", ""],
		["a quoted path with spaces", "todo file.md", "quoted"],
	])("imports %s", async (_name, file, quoted) => {
		const { ctx, dir, run } = setup();
		const target = dir.join(file);
		await Bun.write(target, "# Imported\n- [ ] From cwd\n");
		await run(quoted ? `import "${target}"` : "import");

		const expected: TodoPhase[] = [{ name: "Imported", tasks: [{ content: "From cwd", status: "in_progress" }] }];
		expect(ctx.session.getTodoPhases()).toEqual(expected);
		expect(getLatestTodoPhasesFromEntries(ctx.sessionManager.getBranch())).toEqual(expected);
		expect(ctx.setTodos).toHaveBeenCalledWith(expected);
		expect(ctx.agent.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "developer" }));
		expect(ctx.sessionManager.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "developer" }));
		expect(ctx.showStatus).toHaveBeenCalledWith(`Imported 1 phase(s), 1 task(s) from ${target}.`);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it.each([
		["import parse errors", "import", "Could not parse ", "TODO.md:"],
		["invalid internal-scheme import paths", "import agent://todo", "Failed to read todos:", "internal scheme"],
		["invalid internal-scheme export paths", "export agent://todo", "Failed to write todos:", "internal scheme"],
	])("reports %s without committing", async (_name, command, prefix, detail) => {
		const { ctx, dir, run } = setup(WORK);
		await Bun.write(dir.join("TODO.md"), "# Imported\n- [ ] Valid task\nnot a todo\n");
		await run(command);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining(prefix));
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining(detail));
		expect(ctx.sessionManager.getBranch()).toEqual([]);
		expect(ctx.setTodos).not.toHaveBeenCalled();
	});

	it.each([
		["rm", [/intentionally cleared the todo list/, /Do NOT recreate/i]],
		["rm Auth", [/Do NOT re-add them/i]],
	])("tells the model not to bring back what /todo %s removed", async (command, patterns) => {
		const { run, reminder } = setup([
			{ name: "Foundation", tasks: [{ content: "Scaffold crate", status: "in_progress" }] },
			{ name: "Auth", tasks: [{ content: "Port credential store", status: "pending" }] },
		]);
		await run(command);
		for (const pattern of patterns) expect(reminder()).toMatch(pattern);
	});

	it("keeps status-mutation reminders neutral (no do-not-recreate directive)", async () => {
		const { run, reminder } = setup([
			{ name: "Foundation", tasks: [{ content: "Scaffold crate", status: "in_progress" }] },
		]);
		await run("done");
		expect(reminder()).not.toMatch(/Do NOT/i);
	});

	it("shows open rows readably, hides closed rows until /todo all, and never prints metadata", async () => {
		const schedule = {
			dependencies: [],
			owner: "WorkerA",
			estimate: {
				optimisticSeconds: 60,
				likelySeconds: 120,
				pessimisticSeconds: 240,
				confidence: "medium" as const,
				basis: "view fixture",
				updatedAt: Date.now(),
			},
		};
		const phases: TodoPhase[] = [
			{
				name: "Done phase",
				tasks: [{ content: "Old work", status: "completed", schedule: { ...schedule, owner: undefined } }],
			},
			{
				name: "Work",
				tasks: [
					{ content: "Finished step", status: "completed", schedule: { ...schedule, owner: undefined } },
					{ content: "Build it", status: "in_progress", schedule },
				],
			},
		];
		const { ctx, run, reminder } = setup(phases);

		await run("");
		const view = (ctx.showStatus as Mock<(text: string) => void>).mock.calls.at(-1)![0];
		expect(view).toContain("Work · 1/2 closed");
		expect(view).toMatch(/◐ Build it · .*owner WorkerA/);
		expect(view).not.toContain("Finished step");
		expect(view).toContain("Closed phases: Done phase (1)");
		expect(view).toContain("2 closed row(s) hidden; /todo all lists them.");
		expect(view).not.toContain("omp-todo");

		await run("all");
		const all = (ctx.showStatus as Mock<(text: string) => void>).mock.calls.at(-1)![0];
		expect(all).toContain("☑ Finished step");
		expect(all).toContain("☑ Old work");
		expect(all).not.toContain("omp-todo");

		// The reminder sent to the model after a manual edit carries no base64 metadata either.
		await run("done Build it");
		expect(reminder()).toContain("Build it");
		expect(reminder()).not.toContain("omp-todo");
	});
});
