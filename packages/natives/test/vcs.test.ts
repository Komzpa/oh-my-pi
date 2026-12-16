import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { vcsDiscover, vcsGitClone, vcsGitDiscover, vcsGitRepoInfo } from "../native/index.js";
import * as vcs from "../native/vcs.js";
import { failureOf, spawnText, thrown, useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

async function git(cwd: string, ...args: string[]): Promise<string> {
	// `--no-ext-diff` keeps raw diffs stable under a host `diff.external` (e.g. difftastic).
	if (args[0] === "diff") args = ["diff", "--no-ext-diff", "--no-textconv", ...args.slice(1)];
	const { stdout, stderr, exitCode } = await spawnText(["git", ...args], { cwd });
	if (exitCode !== 0) throw new Error(stderr || stdout);
	return stdout.trimEnd();
}

/**
 * A repository with `files` committed on `main`. The config pins LF checkout (Git for Windows defaults to
 * CRLF), hooks under `.git/hooks` (a global `core.hooksPath` would hide fixture hooks) and no signing.
 */
async function repository(files: Record<string, string> = { "tracked.txt": "one\ntwo\n" }): Promise<string> {
	const root = tempDir("pi-natives-vcs-");
	await git(root, "init", "-q", "-b", "main");
	for (const [key, value] of [
		["user.name", "Native Test"],
		["user.email", "native@example.test"],
		["core.autocrlf", "false"],
		["core.hooksPath", ".git/hooks"],
		["commit.gpgsign", "false"],
	]) {
		await git(root, "config", key, value);
	}
	for (const name in files) await Bun.write(path.join(root, name), files[name]);
	await git(root, "add", ".");
	await git(root, "commit", "-q", "-m", "initial");
	return root;
}

async function hook(root: string, name: string, body: string): Promise<void> {
	const file = path.join(root, ".git", "hooks", name);
	await Bun.write(file, `#!/bin/sh\n${body}\n`);
	await fs.chmod(file, 0o755);
}

describe("in-process VCS bindings", () => {
	test("reads committer time while slow Git leaves the event loop responsive", async () => {
		const root = await repository();
		const repo = vcs.requireGit(root);
		const expected = Number(await git(root, "log", "-1", "--format=%ct")) * 1000;
		expect(await vcs.lastCommitTime(repo)).toBe(expected);
		const bin = path.join(root, "bin");
		await fs.mkdir(bin);
		await fs.writeFile(
			path.join(bin, "git"),
			`#!${process.execPath}\nawait Bun.sleep(150);\nconsole.log('1700000000');\n`,
			{
				mode: 0o755,
			},
		);
		const originalPath = process.env.PATH;
		let ticks = 0;
		const timer = setInterval(() => ticks++, 10);
		try {
			process.env.PATH = `${bin}:${originalPath}`;
			expect(await vcs.lastCommitTime(repo)).toBe(1700000000000);
			expect(ticks).toBeGreaterThan(0);
		} finally {
			clearInterval(timer);
			process.env.PATH = originalPath;
		}
	});

	test("detects staged, unstaged, and untracked working-tree changes", async () => {
		const root = await repository();
		const repo = vcsGitDiscover(root)!;
		expect(await repo.isDirty()).toBe(false);
		await Bun.write(path.join(root, "tracked.txt"), "one\nchanged\n");
		expect(await repo.isDirty()).toBe(true);
		await git(root, "restore", "tracked.txt");
		expect(await repo.isDirty()).toBe(false);
		await Bun.write(path.join(root, "untracked.txt"), "new\n");
		expect(await repo.isDirty()).toBe(true);
		await git(root, "add", "untracked.txt");
		expect(await repo.isDirty()).toBe(true);
	});

	test("shares one native status across every namespace discovery and derived reader", async () => {
		const root = await repository();
		await fs.writeFile(path.join(root, "tracked.txt"), "changed\n");
		await fs.writeFile(path.join(root, "new.txt"), "new\n");
		const native = vcsGitDiscover(root)!;
		const probe = spyOn(Object.getPrototypeOf(native), "statusPorcelain");
		try {
			const discovered = [
				vcs.git(root)!,
				vcs.requireGit(root),
				vcs.repo(root)!.asGit()!,
				vcs.require(root).asGit()!,
				vcs.repoForDisplay(root)!.asGit()!,
			];
			const results = await Promise.all(discovered.map(repo => repo.statusSummary()));
			for (const result of results) expect(result).toEqual({ staged: 0, unstaged: 1, untracked: 1 });
			expect(await discovered[0]!.isDirty()).toBe(true);
			expect(await discovered[1]!.statusPorcelain({ untracked: "normal", nulTerminated: true })).toContain(
				"?? new.txt\0",
			);
			expect(probe).toHaveBeenCalledTimes(2);
		} finally {
			probe.mockRestore();
		}
	}, 30_000);

	test("refreshes after external index and HEAD changes without bypassing the shared interval", async () => {
		const root = await repository();
		const repo = vcs.requireGit(root);
		const starts: number[] = [];
		const native = vcsGitDiscover(root)!;
		const original = native.statusPorcelain.bind(native);
		const probe = spyOn(Object.getPrototypeOf(native), "statusPorcelain").mockImplementation(
			async (
				options: Parameters<typeof native.statusPorcelain>[0],
				signal: Parameters<typeof native.statusPorcelain>[1],
			) => {
				starts.push(performance.now());
				return original(options, signal);
			},
		);
		try {
			expect(await repo.statusSummary()).toEqual({ staged: 0, unstaged: 0, untracked: 0 });
			await fs.writeFile(path.join(root, "tracked.txt"), "staged change\n");
			await git(root, "add", "tracked.txt");
			expect(await vcs.requireGit(root).statusSummary()).toEqual({ staged: 1, unstaged: 0, untracked: 0 });
			await git(root, "commit", "-m", "external commit");
			expect(await repo.statusSummary()).toEqual({ staged: 0, unstaged: 0, untracked: 0 });
			expect(starts).toHaveLength(3);
			for (let index = 1; index < starts.length; index++)
				expect(starts[index]! - starts[index - 1]!).toBeGreaterThanOrEqual(9_999);
		} finally {
			probe.mockRestore();
		}
	}, 30_000);

	test("linked worktrees have independent native probe slots", async () => {
		const root = await repository();
		const linked = path.join(root, "linked");
		await git(root, "worktree", "add", "-b", "linked", linked);
		await fs.writeFile(path.join(linked, "tracked.txt"), "linked change\n");
		const main = vcs.requireGit(root);
		const other = vcs.requireGit(linked);
		expect(vcs.statusEpoch(main)!.identity).not.toBe(vcs.statusEpoch(other)!.identity);
		expect(await Promise.all([main.statusSummary(), other.statusSummary()])).toEqual([
			{ staged: 0, unstaged: 0, untracked: 1 },
			{ staged: 0, unstaged: 1, untracked: 0 },
		]);
	});

	test("counts a rename as one status entry when porcelain uses NUL delimiters", async () => {
		const root = await repository();
		await git(root, "mv", "tracked.txt", "renamed.txt");

		expect(await vcs.requireGit(root).statusSummary()).toEqual({ staged: 1, unstaged: 0, untracked: 0 });
	});

	test("discovers, diffs, applies, stages, and commits", async () => {
		const root = await repository();
		const nested = path.join(root, "nested");
		await Bun.write(path.join(nested, "untracked.txt"), "new\n");
		await Bun.write(path.join(root, "tracked.txt"), "one\nchanged\n");

		const repo = vcsGitDiscover(nested)!;
		expect(vcsGitRepoInfo(nested)?.repoRoot).toBe(root);
		expect(repo.info().repoRoot).toBe(root);
		expect(repo.headSync()).toMatchObject({ kind: "ref", branch: "main" });
		expect(await repo.statusSummary()).toEqual({ staged: 0, unstaged: 1, untracked: 1 });

		const nativePatch = await repo.diffText({});
		expect(nativePatch.trimEnd()).toBe(await git(root, "diff"));
		expect(nativePatch).toContain("diff --git a/tracked.txt b/tracked.txt");

		await git(root, "restore", "tracked.txt");
		expect(await repo.canApplyPatch(nativePatch, {})).toBe(true);
		await repo.applyPatch(nativePatch, {});
		expect(await Bun.file(path.join(root, "tracked.txt")).text()).toBe("one\nchanged\n");

		await repo.stageFiles(["tracked.txt"]);
		expect(await repo.commitCreate("native commit", {})).toBe(await git(root, "rev-parse", "HEAD"));
	});

	test("throws rich VcsError objects", async () => {
		const root = await repository();
		const sha = await git(root, "rev-parse", "HEAD");
		const error = await failureOf(vcsGitDiscover(root)!.cherryPick(sha));
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({ name: "VcsError", code: "EmptyCherryPick", message: expect.stringContaining(sha) });
	});

	test("applies cached patches to an alternate index", async () => {
		const root = await repository();
		const repo = vcsGitDiscover(root)!;
		await Bun.write(path.join(root, "tracked.txt"), "one\nsynthetic\n");
		const patch = await repo.diffText({});
		const indexPath = path.join(root, "synthetic.index");
		await repo.readTree("HEAD", indexPath);
		await repo.applyPatch(patch, { cached: true, indexPath });

		const headTree = await git(root, "rev-parse", "HEAD^{tree}");
		expect(await git(root, "write-tree")).toBe(headTree);
		expect(await repo.writeTree(indexPath)).not.toBe(headTree);
		expect(await git(root, "diff", "--cached")).toBe("");
	});

	test("aborts clone promptly", async () => {
		const controller = new AbortController();
		controller.abort();
		const started = performance.now();
		const target = path.join(tempDir("pi-natives-vcs-clone-"), "clone");
		const error = await failureOf(
			vcsGitClone("https://10.255.255.1/never.git", target, { timeoutMs: 60_000 }, controller.signal),
		);
		expect(error).toMatchObject({ name: "VcsError", code: expect.stringMatching(/^(Canceled|Cli|CliTimeout)$/) });
		expect(performance.now() - started).toBeLessThan(2_000);
	});

	test("cancels a task-backed repository operation without replacing an aborted signal handler", async () => {
		const repo = vcsGitDiscover(await repository())!;
		const controller = new AbortController();
		const onAbort = () => {};
		controller.signal.onabort = onAbort;
		controller.abort();
		await expect(repo.head(controller.signal)).rejects.toMatchObject({ name: "VcsError", code: "Canceled" });
		expect(controller.signal.onabort).toBe(onAbort);
	});

	test("keeps the VcsError shape when an AbortSignal fires before task settlement", async () => {
		const repo = vcsGitDiscover(await repository())!;
		const controller = new AbortController();
		const pending = repo.head(controller.signal);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "VcsError", code: "Canceled" });
	});

	test("rejects quoted path escapes git would not apply", async () => {
		const repo = vcsGitDiscover(await repository())!;
		const patch = ['diff --git "a/\\777.txt" "b/\\777.txt"', "old mode 100644", "new mode 100755", ""].join("\n");
		await expect(repo.applyPatch(patch, {})).rejects.toThrow(/invalid octal escape/);
	});
});

describe("VcsRepo", () => {
	test("dispatches portable Git operations", async () => {
		const root = await repository();
		await Bun.write(path.join(root, "tracked.txt"), "one\nunstaged\n");
		await Bun.write(path.join(root, "staged.txt"), "staged\n");
		await git(root, "add", "staged.txt");

		const repo = vcsDiscover(root)!;
		expect(repo.kind()).toBe("git");
		expect(repo.root()).toBe(root);
		expect(repo.supports("stagedDiff")).toBe(true);
		expect(repo.asGit()).not.toBeNull();
		expect(repo.asJj()).toBeNull();
		expect((await repo.uncommittedDiff([])).trimEnd()).toBe(await git(root, "diff", "HEAD"));
		const required = vcs.require(root, "stagedDiff");
		expect(required.kind()).toBe("git");
		expect(required.supports("revDiff")).toBe(true);
		await required.statusSummary();
		const before = vcs.statusEpoch(required)!;
		vcs.invalidateStatus(root);
		const after = vcs.statusEpoch(required)!;
		expect(after.identity).toBe(before.identity);
		expect(after.generation).toBe(before.generation + 1);
	});

	test("discovers Jujutsu and rejects unsupported features", async () => {
		const root = tempDir("pi-natives-vcs-jj-");
		await fs.mkdir(path.join(root, ".jj", "repo"), { recursive: true });

		const repo = vcsDiscover(root)!;
		expect(repo.kind()).toBe("jj");
		expect(repo.supports("stagedDiff")).toBe(false);
		expect(repo.asGit()).toBeNull();
		expect(repo.asJj()).not.toBeNull();
		expect(vcs.statusEpoch(vcs.repo(root)!)).toBeNull();
		expect(thrown(() => vcs.require(root, "stagedDiff"))).toMatchObject({ name: "VcsError", code: "Unsupported" });
		const unknown = thrown(() => repo.supports("unknown"));
		expect(unknown).toBeInstanceOf(Error);
		expect(unknown).toMatchObject({
			name: "VcsError",
			code: "Backend",
			message: expect.stringContaining("valid: stagedDiff, revDiff"),
		});
	});
});

describe("commitCreate message isolation", () => {
	// commit-msg runs between writing the message and reading it back; each call needs its own message file.
	const recordMessagePath = 'printf \'%s\' "$1" > "$GIT_DIR/seen-msg-path"';

	async function expectPrivateMessageFileRemoved(root: string): Promise<void> {
		const seen = (await Bun.file(path.join(root, ".git", "seen-msg-path")).text()).trim();
		expect(path.basename(seen)).not.toBe("COMMIT_EDITMSG");
		expect(await Bun.file(seen).exists()).toBe(false);
	}

	test("keeps its subject and body when another call replaces COMMIT_EDITMSG", async () => {
		const root = await repository();
		await hook(
			root,
			"commit-msg",
			[
				recordMessagePath,
				"printf '\\nHook-Trailer: kept\\n' >> \"$1\"",
				"printf '%s\\n\\n%s\\n' 'stolen subject' 'stolen body' > \"$GIT_DIR/COMMIT_EDITMSG\"",
			].join("\n"),
		);
		const shared = path.join(root, ".git", "COMMIT_EDITMSG");
		await Bun.write(shared, "preexisting\n");

		const sha = await vcsGitDiscover(root)!.commitCreate("mine subject\n\nmine body\n", { allowEmpty: true });

		expect(sha).toBe(await git(root, "rev-parse", "HEAD"));
		const committed = await git(root, "log", "-1", "--format=%B");
		for (const part of ["mine subject", "mine body", "Hook-Trailer: kept"]) expect(committed).toContain(part);
		expect(committed).not.toContain("stolen subject");
		await expectPrivateMessageFileRemoved(root);
		expect(await Bun.file(shared).text()).toBe("stolen subject\n\nstolen body\n");
	});

	test("leaves no message file behind when noVerify skips the hook", async () => {
		const root = await repository();
		const gitDir = path.join(root, ".git");
		const before = new Set(await fs.readdir(gitDir));

		const sha = await vcsGitDiscover(root)!.commitCreate("private message\n", { allowEmpty: true, noVerify: true });

		expect(sha).toBe(await git(root, "rev-parse", "HEAD"));
		expect(await git(root, "log", "-1", "--format=%B")).toBe("private message");
		expect((await fs.readdir(gitDir)).filter(name => !before.has(name))).toEqual([]);
	});

	test("removes the message file when commit-msg rejects the commit", async () => {
		const root = await repository();
		await hook(root, "commit-msg", `${recordMessagePath}\nexit 1`);
		const shared = path.join(root, ".git", "COMMIT_EDITMSG");
		await Bun.write(shared, "preexisting\n");
		const head = await git(root, "rev-parse", "HEAD");

		await expect(vcsGitDiscover(root)!.commitCreate("will not land\n", { allowEmpty: true })).rejects.toThrow();

		expect(await git(root, "rev-parse", "HEAD")).toBe(head);
		await expectPrivateMessageFileRemoved(root);
		// Hooks that ignore `$1` and read COMMIT_EDITMSG see this call's message.
		expect(await Bun.file(shared).text()).toBe("will not land\n");
	});
});

describe.skipIf(process.platform === "win32")("commit compare-and-swap", () => {
	// `commit-msg` runs after the expected-HEAD check and before the swap that updates HEAD.
	test.each([
		["a HEAD move", true],
		["a branch deletion", false],
	])("reports %s inside the hook window as HeadMoved", async (_label, move) => {
		const root = await repository();
		const repo = vcs.git(root)!;
		const base = (await repo.headSha())!;
		// A concurrent commit with the same tree, moved in by Git while this commit is in flight.
		const moved = move ? await repo.commitTree(base, [base], "concurrent") : undefined;
		await hook(
			root,
			"commit-msg",
			moved ? `git update-ref refs/heads/main ${moved}` : "git update-ref -d refs/heads/main",
		);
		await Bun.write(path.join(root, "tracked.txt"), "changed\n");
		await repo.stageFiles(["tracked.txt"]);

		const error = await failureOf(repo.commitCreate("raced", { expectedHead: base }));

		if (!vcs.isVcsError(error)) throw error;
		expect(error.code).toBe("HeadMoved");
		expect(error.message).toContain(base);
		expect(error.message).toContain(moved ?? "found unborn HEAD");
		expect((await repo.headSha()) ?? null).toBe(moved ?? null);
	});
});

describe("unresolved index commits", () => {
	/** Content conflict on `conflicted.txt` (stages 1-3, no stage 0) plus a staged `extra.txt`. */
	async function conflictedCheckout() {
		const root = await repository({ "conflicted.txt": "base\n", "kept.txt": "kept\n" });
		for (const [branch, create] of [
			["side", true],
			["main", false],
		] as const) {
			await git(root, "checkout", "-q", ...(create ? ["-b"] : []), branch);
			await Bun.write(path.join(root, "conflicted.txt"), `${branch}\n`);
			await git(root, "commit", "-q", "-am", branch);
		}
		const head = await git(root, "rev-parse", "HEAD");
		expect((await spawnText(["git", "merge", "side"], { cwd: root })).exitCode).not.toBe(0);
		const stages = (await git(root, "ls-files", "-s", "--", "conflicted.txt")).split("\n");
		expect(stages.map(line => line.split(/\s+/)[2]).sort()).toEqual(["1", "2", "3"]);
		await Bun.write(path.join(root, "extra.txt"), "extra\n");
		await git(root, "add", "extra.txt");
		return { root, head, repo: vcsGitDiscover(root)! };
	}

	async function expectUnmerged(operation: Promise<unknown>, file: string, context: string): Promise<void> {
		const error = await failureOf(operation);
		expect(error).toMatchObject({ name: "VcsError", code: "Backend" });
		if (!(error instanceof Error)) throw error;
		expect(error.message).toStartWith(context);
		expect(error.message).toContain("unmerged entries");
		expect(error.message).toContain(file);
	}

	async function expectNothingCommitted(root: string, head: string, unmerged?: string): Promise<void> {
		expect(await git(root, "rev-parse", "HEAD")).toBe(head);
		expect(await git(root, "ls-tree", "-r", "--name-only", "HEAD")).not.toContain("extra.txt");
		if (unmerged) expect(await git(root, "ls-files", "-u", "--", unmerged)).toContain(unmerged);
	}

	test("refuses to commit an unresolved index and commits once resolved", async () => {
		const { root, head, repo } = await conflictedCheckout();
		await hook(root, "pre-commit", "echo ran > hook-ran");
		const hookMarker = Bun.file(path.join(root, "hook-ran"));

		for (const options of [{}, { allowEmpty: true }, { amend: true }, { noVerify: true }]) {
			await expectUnmerged(repo.commitCreate("should refuse", options), "conflicted.txt", "git commit:");
		}
		expect(await hookMarker.exists()).toBe(false);
		await expectNothingCommitted(root, head, "conflicted.txt");

		await git(root, "add", "conflicted.txt");
		const sha = await repo.commitCreate("resolved", {});
		expect(sha).toBe(await git(root, "rev-parse", "HEAD"));
		expect(sha).not.toBe(head);
		expect(await hookMarker.exists()).toBe(true);
		const names = (await git(root, "ls-tree", "-r", "--name-only", "HEAD")).split("\n");
		expect(names).toContain("conflicted.txt");
		expect(names).toContain("extra.txt");
		expect(await git(root, "ls-files", "-u")).toBe("");
	});

	test("refuses write-tree and pathspec commits from an unresolved default or alternate index", async () => {
		const { root, head, repo } = await conflictedCheckout();
		const alternate = path.join(root, "conflicted.index");
		await fs.copyFile(path.join(root, ".git/index"), alternate);

		await expectUnmerged(repo.writeTree(), "conflicted.txt", "git write-tree:");
		await expectUnmerged(repo.writeTree(alternate), "conflicted.txt", "git write-tree:");
		await expectUnmerged(repo.commitCreate("partial", { files: ["extra.txt"] }), "conflicted.txt", "git commit:");
		await expectNothingCommitted(root, head, "conflicted.txt");

		await git(root, "add", "conflicted.txt");
		await expectUnmerged(
			repo.commitCreate("partial", { files: ["extra.txt"], indexPath: alternate }),
			"conflicted.txt",
			"git commit:",
		);
		await expectNothingCommitted(root, head);
	});

	test("refuses a pathspec commit when a pre-commit hook leaves unresolved stages", async () => {
		const root = await repository({ "tracked.txt": "base\n" });
		await Bun.write(path.join(root, "extra.txt"), "extra\n");
		await git(root, "add", "extra.txt");
		const head = await git(root, "rev-parse", "HEAD");
		await hook(
			root,
			"pre-commit",
			[
				"set -e",
				"base=$(git rev-parse HEAD:tracked.txt)",
				"ours=$(printf 'ours\\n' | git hash-object -w --stdin)",
				"git update-index --force-remove tracked.txt",
				'printf \'100644 %s 1\\ttracked.txt\\n100644 %s 2\\ttracked.txt\\n\' "$base" "$ours" | git update-index --index-info',
				"echo ran > hook-ran",
			].join("\n"),
		);

		await expectUnmerged(
			vcsGitDiscover(root)!.commitCreate("partial", { files: ["extra.txt"] }),
			"tracked.txt",
			"git commit:",
		);
		expect(await Bun.file(path.join(root, "hook-ran")).exists()).toBe(true);
		await expectNothingCommitted(root, head, "tracked.txt");
	});
});
