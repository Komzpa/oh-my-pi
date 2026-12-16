import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

it("SessionManager.open with throwIfMissing fails closed on missing or empty files, without writing", async () => {
	await using root = await TempDir.create("pi-open-throw-missing-");
	const missing = path.join(root.path(), "missing.jsonl");
	const empty = path.join(root.path(), "empty.jsonl");
	await Bun.write(empty, "");
	const open = (file: string) => SessionManager.open(file, undefined, undefined, { throwIfMissing: true });
	await expect(open(missing)).rejects.toThrow(/ENOENT/);
	expect(await Bun.file(missing).exists()).toBe(false);
	await expect(open(empty)).rejects.toThrow(/holds no entries/);
	expect(await Bun.file(empty).text()).toBe("");
});

it("SessionManager.open still mints at a missing path without the flag, keeping --session working", async () => {
	await using root = await TempDir.create("pi-open-mint-default-");
	const fresh = path.join(root.path(), "fresh.jsonl");
	const manager = await SessionManager.open(fresh, undefined, undefined, { initialCwd: root.path() });
	expect(manager.getSessionFile()).toBe(path.resolve(fresh));
	expect(await Bun.file(fresh).exists()).toBe(true);
	await manager.close();
});

describe("strict resume source freshness", () => {
	for (const change of ["unchanged", "delete", "truncate", "replace", "append"] as const) {
		it(`handles ${change} during the cwd probe`, async () => {
			await using rootDir = await TempDir.create("pi-open-freshness-");
			const root = rootDir.path();
			const file = path.join(root, "session.jsonl");
			const header = (id: string) =>
				JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: root }) + "\n";
			await Bun.write(file, header("original"));
			const originalAccess = fs.promises.access;
			let changed = false;
			const access = spyOn(fs.promises, "access").mockImplementation(async (target, mode) => {
				if (target === root && !changed) {
					changed = true;
					if (change === "delete") fs.unlinkSync(file);
					if (change === "truncate") fs.truncateSync(file);
					if (change === "replace") {
						fs.writeFileSync(file + ".new", header("replaced"));
						fs.renameSync(file + ".new", file);
					}
					if (change === "append")
						fs.appendFileSync(
							file,
							JSON.stringify({
								type: "custom",
								id: "added",
								parentId: null,
								timestamp: new Date().toISOString(),
								customType: "freshness-test",
								data: {},
							}) + "\n",
						);
				}
				return originalAccess(target, mode);
			});
			try {
				if (change === "delete" || change === "truncate") {
					await expect(SessionManager.open(file, undefined, undefined, { throwIfMissing: true })).rejects.toThrow(
						change === "delete" ? /ENOENT/ : /holds no entries/,
					);
				} else {
					const session = await SessionManager.open(file, undefined, undefined, { throwIfMissing: true });
					try {
						expect(session.getSessionId()).toBe(change === "replace" ? "replaced" : "original");
						if (change === "append") expect(session.getEntries().some(entry => entry.id === "added")).toBe(true);
					} finally {
						await session.close();
					}
				}
				expect(changed).toBe(true);
			} finally {
				access.mockRestore();
			}
		});
	}
});

it("freshness reopen adopts a replacement after probing and rejects a truncated replacement", async () => {
	await using rootDir = await TempDir.create("pi-open-freshness-");
	const root = rootDir.path();
	const file = path.join(root, "saved.jsonl");
	const header = JSON.stringify({ type: "session", version: 3, id: "saved", timestamp: "2026-01-01", cwd: root });
	const transcript = (value: string) =>
		`${header}\n${JSON.stringify({ type: "custom", id: value, parentId: null, timestamp: "2026-01-01", customType: "snapshot", data: { value } })}\n`;
	for (const replacement of [transcript("fresh"), ""]) {
		const storage = new MemorySessionStorage();
		storage.writeTextSync(file, transcript("stale"));
		const read = storage.readText.bind(storage);
		const probe = spyOn(storage, "readText").mockImplementationOnce(async path => {
			const body = await read(path);
			storage.writeTextSync(path, replacement);
			return body;
		});
		try {
			const opening = SessionManager.open(file, root, storage, { throwIfMissing: true, suppressBreadcrumb: true });
			if (replacement) {
				const manager = await opening;
				expect(manager.getEntries().map(entry => entry.id)).toEqual(["fresh"]);
				await manager.close();
			} else {
				await expect(opening).rejects.toThrow(/holds no entries/);
				expect(await read(file)).toBe("");
			}
		} finally {
			probe.mockRestore();
		}
	}
});
