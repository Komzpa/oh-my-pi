import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createReadOnlyGuard } from "@oh-my-pi/pi-coding-agent/task/read-only-guard";

it("allows read-only commands and untracked build output but detects further edits to an already-dirty file", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "readonly-guard-"));
	try {
		await Bun.$`git init -q ${cwd}`.quiet();
		await Bun.write(path.join(cwd, "tracked"), "indexed");
		await Bun.$`git -C ${cwd} add tracked`.quiet();
		await Bun.write(path.join(cwd, "tracked"), "already dirty");
		const check = await createReadOnlyGuard(cwd);
		await Bun.$`git -C ${cwd} status --short`.quiet();
		await Bun.write(path.join(cwd, "untracked-build"), "output");
		expect(await check?.()).toBeUndefined();
		await Bun.write(path.join(cwd, "tracked"), "another dirty value");
		expect(await check?.()).toContain("tracked checkout changed");
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

async function initCommittedRepo(dir: string, filename = "tracked.txt", content = "initial"): Promise<string> {
	await Bun.$`git init -q ${dir}`.quiet();
	await Bun.$`git -C ${dir} config user.email test@example.com`.quiet();
	await Bun.$`git -C ${dir} config user.name Test`.quiet();
	await Bun.write(path.join(dir, filename), content);
	await Bun.$`git -C ${dir} add ${filename}`.quiet();
	await Bun.$`git -C ${dir} commit -qm init`.quiet();
	return (await Bun.$`git -C ${dir} rev-parse HEAD`.text()).trim();
}

it("skips guarding unrelated parent checkout when all reads are outside any git repo", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "readonly-guard-parent-"));
	const external = await fs.mkdtemp(path.join(os.tmpdir(), "readonly-guard-ext-"));
	try {
		await initCommittedRepo(cwd);
		const artifact = path.join(external, "ownership.json");
		await Bun.write(artifact, "{}");
		const check = await createReadOnlyGuard(cwd, { reads: [artifact] });
		expect(check).toBeUndefined();
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
		await fs.rm(external, { recursive: true, force: true });
	}
});

it("guards declared read repo instead of unrelated parent checkout", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "readonly-guard-repoa-"));
	const other = await fs.mkdtemp(path.join(os.tmpdir(), "readonly-guard-repob-"));
	try {
		await initCommittedRepo(cwd, "a.txt", "a0");
		await initCommittedRepo(other, "b.txt", "b0");
		const otherFile = path.join(other, "b.txt");
		const check = await createReadOnlyGuard(cwd, { reads: [otherFile] });
		expect(check).toBeDefined();
		// Mutating + committing in unrelated parent repo A does not trip the guard.
		await Bun.write(path.join(cwd, "a.txt"), "a1");
		await Bun.$`git -C ${cwd} add a.txt && git -C ${cwd} commit -qm autosync`.quiet();
		expect(await check?.()).toBeUndefined();
		// Mutating the declared read repo B still fails.
		await Bun.write(otherFile, "b1");
		const failure = await check?.();
		expect(failure).toContain("tracked checkout changed");
		expect(failure).toContain(path.basename(other));
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
		await fs.rm(other, { recursive: true, force: true });
	}
});

it("still guards parent checkout when a read path is inside it or workspace is explicit", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "readonly-guard-neg-"));
	const external = await fs.mkdtemp(path.join(os.tmpdir(), "readonly-guard-neg-ext-"));
	try {
		await initCommittedRepo(cwd, "inside.txt", "v0");
		const inside = path.join(cwd, "inside.txt");
		const outside = path.join(external, "outside.json");
		await Bun.write(outside, "{}");

		const checkInside = await createReadOnlyGuard(cwd, { reads: [inside] });
		const checkExplicit = await createReadOnlyGuard(cwd, { reads: [outside], explicitWorkspace: true });
		await Bun.write(inside, "v1");
		expect(await checkInside?.()).toContain("tracked checkout changed");
		expect(await checkExplicit?.()).toContain("tracked checkout changed");
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
		await fs.rm(external, { recursive: true, force: true });
	}
});
