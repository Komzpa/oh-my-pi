import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { shortenPath } from "@oh-my-pi/pi-tui/render/render-utils";

export interface ReadOnlyGuardOptions {
	reads?: readonly string[];
	explicitWorkspace?: boolean;
}

/** Discover the git repository containing a directory or file path; `null` outside any checkout. */
export function discoverGitRepoForPath(target: string): ReturnType<typeof vcs.git> {
	let dir = target;
	try {
		if (!statSync(target).isDirectory()) dir = path.dirname(target);
	} catch {
		dir = path.dirname(target);
		while (!existsSync(dir)) {
			const parent = path.dirname(dir);
			if (parent === dir) return null;
			dir = parent;
		}
	}
	return vcs.git(dir);
}

/** Detect tracked checkout changes, including edits to already-dirty files. No rollback: other writers may own them. */
export async function createReadOnlyGuard(
	cwd: string,
	options?: ReadOnlyGuardOptions,
): Promise<(() => Promise<string | undefined>) | undefined> {
	const targets: Array<{ label: string; repo: NonNullable<ReturnType<typeof vcs.git>> }> = [];
	const seen = new Set<string>();
	const addTarget = (label: string, repo: ReturnType<typeof vcs.git>) => {
		if (!repo) return;
		const root = repo.info().repoRoot;
		if (seen.has(root)) return;
		seen.add(root);
		targets.push({ label, repo });
	};
	const reads = options?.reads ?? [];
	if (options?.explicitWorkspace === true || reads.length === 0) {
		addTarget(cwd, vcs.git(cwd));
	}
	for (const entry of reads) {
		const repo = discoverGitRepoForPath(entry);
		if (!repo) continue;
		addTarget(repo.info().repoRoot, repo);
	}
	if (targets.length === 0) return undefined;
	const fingerprint = async (repo: NonNullable<ReturnType<typeof vcs.git>>) => {
		const [head, status, staged, unstaged] = await Promise.all([
			repo.headSha(),
			repo.statusPorcelain({ untracked: "no" }),
			repo.diffText({ cached: true, binary: true }),
			repo.diffText({ binary: true }),
		]);
		return Bun.hash(JSON.stringify([head, status, staged, unstaged]));
	};
	const before = await Promise.all(targets.map(async target => ({ ...target, hash: await fingerprint(target.repo) })));
	return async () => {
		for (const target of before) {
			try {
				if ((await fingerprint(target.repo)) !== target.hash) {
					return `Read-only worker failed: tracked checkout changed at ${shortenPath(target.label)}; inspect git diff/status before retrying (concurrent writers also count).`;
				}
			} catch {
				return `Read-only worker failed: cannot verify tracked checkout at ${shortenPath(target.label)}; inspect git status before retrying.`;
			}
		}
		return undefined;
	};
}
