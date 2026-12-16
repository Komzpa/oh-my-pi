import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

function unansweredSession(tempDir: TempDir): SessionManager {
	const session = SessionManager.create(tempDir.path(), tempDir.path());
	session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	return session;
}

describe("SessionManager draft", () => {
	it("is consumed once, and saving an empty string clears it", async () => {
		using tempDir = TempDir.createSync("pi-session-draft-");
		const session = unansweredSession(tempDir);
		await session.saveDraft("stale");
		await session.saveDraft("");
		expect(await session.consumeDraft()).toBeNull();
		await session.saveDraft("unsent text");
		expect(await session.consumeDraft()).toBe("unsent text");
		expect(await session.consumeDraft()).toBeNull();
	});

	it("forces the session onto disk and lives in the artifacts dir so dropSession cleans it", async () => {
		using tempDir = TempDir.createSync("pi-session-draft-");
		// Unanswered: without ensureOnDisk no session file exists and --resume could never reach the draft.
		const session = unansweredSession(tempDir);
		await session.saveDraft("queued for next time");
		const sessionFile = session.getSessionFile()!;
		const draft = path.join(session.getArtifactsDir()!, "draft.txt");
		expect(fs.existsSync(sessionFile)).toBe(true);
		expect(fs.existsSync(draft)).toBe(true);
		await session.dropSession(sessionFile);
		expect(fs.existsSync(draft)).toBe(false);
	});

	it("is a no-op for in-memory sessions", async () => {
		const session = SessionManager.inMemory();
		await session.saveDraft("ignored");
		expect(await session.consumeDraft()).toBeNull();
	});

	it("returns editor state only for the draft text it was saved with, once", async () => {
		using tempDir = TempDir.createSync("@pi-session-draft-state-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await session.flush();
		const state = {
			cursor: { line: 0, col: 3 },
			pastes: [[1, "payload"]] as [number, string][],
			atoms: [],
			pasteCounter: 1,
		};

		await session.saveDraft("abc [Paste #1, 7 chars]", state);
		expect(await session.consumeDraft()).toBe("abc [Paste #1, 7 chars]");
		expect(await session.consumeDraftState("abc [Paste #1, 7 chars]")).toEqual({ ...state, images: [] });
		expect(await session.consumeDraftState("abc [Paste #1, 7 chars]")).toBeNull();

		// Image bytes live in sidecar files bound to the same text; consuming deletes them.
		const withImages = { ...state, images: [{ mimeType: "image/png", data: "QUJD", link: "local://a.png" }] };
		await session.saveDraft("pic", withImages);
		const dir = session.getArtifactsDir()!;
		expect(await Bun.file(path.join(dir, "draft-image-0.b64")).text()).toBe("QUJD");
		expect(await session.consumeDraftState("pic")).toEqual(withImages);
		expect(await Bun.file(path.join(dir, "draft-image-0.b64")).exists()).toBe(false);
		await session.saveDraft("pic", withImages);
		await session.saveDraft("pic");
		expect(await Bun.file(path.join(dir, "draft-image-0.b64")).exists()).toBe(false);

		// A text-only save drops the earlier state; mismatched text never receives stale state.
		await session.saveDraft("first", state);
		await session.saveDraft("second");
		expect(await session.consumeDraftState("second")).toBeNull();
		await session.saveDraft("third", state);
		expect(await session.consumeDraftState("different")).toBeNull();
		await session.saveDraft("");
		expect(await session.consumeDraft()).toBeNull();
	});
});
