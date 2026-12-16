import * as fs from "node:fs";
import * as path from "node:path";
/**
 * Regression: the per-turn supersede/useless prune pass rewrote the live context without persisting it, so
 * fork/resume rebuilt a divergent prefix and cold-missed the prompt cache. A from-disk rebuild must match live state.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AdvisorOutputQuarantinedError, AdvisorRuntime } from "@oh-my-pi/pi-coding-agent/advisor/runtime";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { updateEvalState } from "@oh-my-pi/pi-coding-agent/eval/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, harnessDir, sonnet } from "./helpers/t-agent-session-7";
import { userMsg as user } from "./utilities";

const BIG_CALL_ID = "call-big-useless";
const BIG_TEXT = "match line\n".repeat(20000);
const ADVISOR_REPLY = "ADVISOR_REPLY_SENTINEL";
const FIRST_PROMPT = "Investigate every module of the project.";
const model = sonnet();
const assistantMessage = (content: AssistantMessage["content"]): AssistantMessage => ({
	...createAssistantMessage(""),
	content,
	model: model.id,
	stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
});
const say = (text: string) => assistantMessage([{ type: "text", text }]);

function toolResult(toolCallId: string, toolName: string, text: string, useless = false): ToolResultMessage {
	const content = [{ type: "text" as const, text }];
	return { role: "toolResult", toolCallId, toolName, content, isError: false, useless, timestamp: Date.now() };
}

const grepCall = (id: string, pattern: string) =>
	assistantMessage([{ type: "toolCall", id, name: "grep", arguments: { pattern } }]);

/** A prune-elided copy of a tool result, as the rebuild produces it. */
const pruned = (message: AgentMessage) =>
	({ ...message, content: [{ type: "text", text: USELESS_NOTICE }], prunedAt: Date.now() }) as AgentMessage;

function resultText(messages: AgentMessage[]): string | undefined {
	const message = messages.find(candidate => candidate.role === "toolResult" && candidate.toolCallId === BIG_CALL_ID);
	const block = message?.role === "toolResult" ? message.content.find(part => part.type === "text") : undefined;
	return block?.type === "text" ? block.text : undefined;
}

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
});

/**
 * Session whose only prune candidate is a big useless result inside the cache-warm window.
 * `seed` appends more history behind it before the session starts.
 */
function setup(options: { seed?: (sessionManager: SessionManager) => void } = {}) {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	[
		user(FIRST_PROMPT),
		grepCall(BIG_CALL_ID, "TODO"),
		toolResult(BIG_CALL_ID, "grep", BIG_TEXT, true),
		say("Nothing relevant found; moving on."),
	].forEach(message => sessionManager.appendMessage(message));
	options.seed?.(sessionManager);
	const advisorModel = createMockModel({ provider: "anthropic", handler: { content: [ADVISOR_REPLY] } });
	const { session } = createTestSession({
		sessionManager,
		messages: [],
		mock: { provider: "anthropic", handler: { content: ["Primary step done."] } },
		settings: { "compaction.dropUseless": true, "compaction.supersedeReads": true },
		config: {
			advisorStreamFn: advisorModel.stream,
			// Enough for `#withEvalStateContext` to append its synthetic message once history holds an `eval` call.
			evalToolSession: {
				cwd: harnessDir().path(),
				getEvalSessionId: () => `prune-persistence-eval:${harnessDir().path()}`,
			} as unknown as ToolSession,
		},
	});
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	return { session, sessionManager, advisorModel };
}

/** Commits a turn outside the agent loop (no advisor review); its agent end runs the prune pass. */
async function commitTurn(session: AgentSession, messages: AgentMessage[] = [say("Continuing.")]) {
	for (const message of messages) session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages });
	await session.waitForIdle();
}

/** Counts advisor context resets caused by a changed delivered prefix during `run`. */
async function prefixResets(run: () => Promise<void>): Promise<number> {
	const debug = vi.spyOn(logger, "debug");
	await run();
	return debug.mock.calls.filter(
		([message, details]) =>
			message === "advisor context reset" && JSON.stringify(details).includes("delivered-prefix-changed"),
	).length;
}

/** An AdvisorRuntime over a stub agent whose transcript is `snapshotMessages()`. */
function runtimeOver(snapshotMessages: () => AgentMessage[], prompt = async (_input: unknown) => {}) {
	const agent = { prompt, abort: () => {}, reset: () => {}, state: { messages: [] } };
	return new AdvisorRuntime(agent, { snapshotMessages }, 0);
}

describe("AgentSession per-turn prune persistence", () => {
	it("persists the pruned rewrite so a from-disk rebuild matches the live context", async () => {
		const { session, sessionManager } = setup();
		await commitTurn(session);
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);

		await sessionManager.flush();
		const reloaded = await SessionManager.open(sessionManager.getSessionFile()!, harnessDir().path());
		expect(resultText(reloaded.buildSessionContext().messages)).toBe(USELESS_NOTICE);
	});

	it("prunes a result behind an OpenAI remote compaction that the active model reads instead of replaying", async () => {
		const { session } = setup({
			seed: sessionManager => {
				const keptId = sessionManager.appendMessage(user("After the grep."));
				const compactionItem = { type: "compaction", encrypted_content: "opaque-native-state" };
				sessionManager.appendCompaction("Remote compaction placeholder", "Remote compaction", keptId, 10_000, {
					method: "remote",
					preserveData: {
						openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
					},
				});
			},
		});
		// Claude reads the raw history behind the compaction it cannot replay.
		expect(resultText(session.agent.state.messages)).toBe(BIG_TEXT);

		await commitTurn(session);

		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);
	});

	it("persists a newly rebuilt eval snapshot at prune so resume keeps the live request context", async () => {
		const { session, sessionManager } = setup();
		const dir = harnessDir().path();
		const evalSessionId = `prune-persistence-eval:${dir}`;
		const evalCallId = "call-eval-before-prune";
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: evalCallId, name: "eval", arguments: { code: "1 + 1" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			usage: {
				input: 10,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: evalCallId,
			toolName: "eval",
			content: [{ type: "text", text: "2" }],
			isError: false,
			timestamp: Date.now(),
		});
		updateEvalState({ cwd: dir, getEvalSessionId: () => evalSessionId } as ToolSession, {
			language: "js",
			kernelId: "prune-eval-kernel",
			alive: true,
		});
		await sessionManager.flush();

		await commitTurn(session, [say("Continuing after eval.")]);
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);

		const liveMessages = session.agent.state.messages;
		const liveSnapshotIndex = liveMessages.findIndex(
			message => message.role === "custom" && message.customType === "eval-state-context",
		);
		expect(liveSnapshotIndex).toBeGreaterThan(-1);
		const liveSnapshot = liveMessages[liveSnapshotIndex];
		if (liveSnapshot?.role !== "custom") throw new Error("Expected the live eval snapshot");

		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const resumed = await SessionManager.open(sessionFile, dir);
		try {
			const resumedMessages = resumed.buildSessionContext().messages;
			const resumedSnapshotIndex = resumedMessages.findIndex(
				message => message.role === "custom" && message.customType === "eval-state-context",
			);
			expect(resumedSnapshotIndex).toBe(liveSnapshotIndex);
			const requestIdentity = (messages: AgentMessage[]) =>
				JSON.stringify(messages, (key, value) => (key === "errorId" ? undefined : value));
			expect(requestIdentity(resumedMessages)).toBe(requestIdentity(liveMessages));
			expect(requestIdentity(session.buildDisplaySessionContext().messages)).toBe(requestIdentity(resumedMessages));
		} finally {
			await resumed.close();
		}
	});

	it("appends the automatic prune without rewriting the journal so resume and fork match live", async () => {
		const { session, sessionManager } = setup();
		const dir = harnessDir().path();
		// Baseline: flush the seeded history, then snapshot the journal identity
		// and bytes before the automatic per-turn prune fires.
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const before = fs.statSync(sessionFile);
		const beforeBytes = fs.readFileSync(sessionFile);
		const size0 = beforeBytes.length;
		expect(size0).toBeGreaterThan(0);

		await commitTurn(session, [say("Continuing.")]);
		await sessionManager.flush();

		// Live context is blanked with prunedAt set.
		const live = session.agent.state.messages.find(
			candidate => candidate.role === "toolResult" && candidate.toolCallId === BIG_CALL_ID,
		);
		if (live?.role !== "toolResult" || !Array.isArray(live.content)) {
			throw new Error("Expected the seeded tool result in live agent state");
		}
		const liveText = live.content.find(block => block.type === "text");
		expect(liveText?.type === "text" ? liveText.text : undefined).toBe(USELESS_NOTICE);
		expect(live.prunedAt).toBeDefined();
		if (typeof live.prunedAt !== "number") throw new Error("Expected a numeric prunedAt on the live result");
		const livePrunedAt = live.prunedAt;

		// Append-only: same inode, larger file, original prefix byte-identical.
		const after = fs.statSync(sessionFile);
		const afterBytes = fs.readFileSync(sessionFile);
		expect(after.ino).toBe(before.ino);
		expect(afterBytes.length).toBeGreaterThan(size0);
		expect(Buffer.from(afterBytes.subarray(0, size0)).equals(beforeBytes)).toBe(true);

		// Raw payload stays on disk (in the preserved prefix); the appended
		// tail carries exactly one prune overlay line and none of the payload.
		expect(afterBytes.toString("utf8")).toContain("match line");
		const tailText = afterBytes.subarray(size0).toString("utf8");
		expect(tailText).not.toContain("match line");
		const tailLines = tailText.split("\n").filter(line => line.trim().length > 0);
		const pruneLines = tailLines.filter(line => line.includes("tool_result_prune"));
		expect(pruneLines.length).toBe(1);

		function expectPrunedRebuild(messages: AgentMessage[], prunedAt: number): void {
			const rebuilt = messages.find(
				candidate => candidate.role === "toolResult" && candidate.toolCallId === BIG_CALL_ID,
			);
			if (rebuilt?.role !== "toolResult" || !Array.isArray(rebuilt.content)) {
				throw new Error("Expected the seeded tool result in the rebuilt context");
			}
			const text = rebuilt.content.find(block => block.type === "text");
			expect(text?.type === "text" ? text.text : undefined).toBe(USELESS_NOTICE);
			expect(rebuilt.prunedAt).toBe(prunedAt);
		}

		// Resume: reopening the file projects the same blanked content.
		const resumed = await SessionManager.open(sessionFile, dir);
		expectPrunedRebuild(resumed.buildSessionContext().messages, livePrunedAt);
		await resumed.close();

		// Branch scoping: the path ending at the target itself excludes the
		// later prune overlay, so it still shows the original payload.
		const target = sessionManager
			.getBranch()
			.find(
				candidate =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolCallId === BIG_CALL_ID,
			);
		if (target?.type !== "message") throw new Error("Expected the seeded tool result entry on the branch");
		const scoped = sessionManager
			.getBranch(target.id)
			.find(
				candidate =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolCallId === BIG_CALL_ID,
			);
		expect(
			scoped?.type === "message" && scoped.message.role === "toolResult" ? scoped.message.content : undefined,
		).toEqual([{ type: "text", text: BIG_TEXT }]);
		expect(
			scoped?.type === "message" && scoped.message.role === "toolResult" ? scoped.message.prunedAt : undefined,
		).toBeUndefined();

		// Fork (branch): a branched copy projects the same blanked content.
		const leaf = sessionManager.getBranch().at(-1);
		if (!leaf || typeof leaf !== "object" || !("id" in leaf)) {
			throw new Error("Expected a leaf entry with an id");
		}
		const leafId = leaf.id;
		if (typeof leafId !== "string") throw new Error("Expected a string leaf id");
		const forkedFile = sessionManager.createBranchedSession(leafId);
		if (!forkedFile) throw new Error("Expected createBranchedSession to return a file");
		const forked = await SessionManager.open(forkedFile, dir);
		expectPrunedRebuild(forked.buildSessionContext().messages, livePrunedAt);
		await forked.close();

		// Fork (file copy): a forked manager projects the same blanked content.
		const forkedCopy = await SessionManager.forkFrom(sessionFile, dir, path.join(dir, "fork"), undefined, {
			suppressBreadcrumb: true,
		});
		expectPrunedRebuild(forkedCopy.buildSessionContext().messages, livePrunedAt);
		await forkedCopy.close();
	});

	it.each([false, true])(
		"dropImages strips raw pruned images without charging hidden tokens (visible image: %s)",
		async visibleImage => {
			const { session, sessionManager } = setup();
			const dir = harnessDir().path();
			const IMAGE_CALL_ID = "call-image-pruned";
			const imageResultId = sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: IMAGE_CALL_ID,
				toolName: "read",
				content: [
					{ type: "text", text: "screenshot" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
				isError: false,
				timestamp: Date.now(),
			});
			sessionManager.appendToolResultPrune([{ entryId: imageResultId, notice: "[pruned]" }], Date.now());

			// The projected branch shows the text-only notice; the raw entry still holds the image.
			const projected = sessionManager.getBranch().find(entry => entry.id === imageResultId);
			expect(JSON.stringify(projected)).not.toContain("image/png");
			expect(JSON.stringify(sessionManager.getEntry(imageResultId))).toContain("image/png");

			let expectedSaving = 0;
			if (visibleImage) {
				const message: AgentMessage = {
					role: "user",
					content: [
						{ type: "text", text: "visible" },
						{ type: "image", data: "AAAA", mimeType: "image/png" },
					],
					timestamp: Date.now(),
				};
				const tokenizer = new Tokenizer(session.model);
				expectedSaving =
					tokenizer.countMessage(message, { excludeEncryptedReasoning: true }) -
					tokenizer.countMessage(
						{ ...message, content: [{ type: "text", text: "visible" }] },
						{ excludeEncryptedReasoning: true },
					);
				sessionManager.appendMessage(message);
			}
			const { removed, tokensFreed } = await session.dropImages();
			expect(removed).toBe(visibleImage ? 2 : 1);
			expect(tokensFreed).toBe(expectedSaving);
			expect(JSON.stringify(sessionManager.getEntry(imageResultId))).not.toContain("image/png");
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected persisted session file");
			const reopened = await SessionManager.open(file, dir);
			try {
				expect(JSON.stringify(reopened.getEntry(imageResultId))).not.toContain("image/png");
			} finally {
				await reopened.close();
			}
		},
	);

	it("settles the run and keeps the appended prune when its flush fails", async () => {
		const { session, sessionManager } = setup();
		const flush = vi.spyOn(sessionManager, "flush").mockRejectedValueOnce(new Error("injected flush failure"));
		const settles: string[] = [];
		const notices: string[] = [];
		session.subscribeRunState(state => settles.push(state));
		session.subscribe(event => {
			if (event.type === "agent_end" || event.type === "agent_pause") settles.push(event.type);
			if (event.type === "notice") notices.push(event.message);
		});
		await commitTurn(session);

		// The loop end opens the run it ends: the run reports idle and publishes one
		// agent_end, so the UI stops its working indicator instead of spinning forever.
		expect(flush).toHaveBeenCalled();
		expect(settles).toEqual(["running", "idle", "agent_end"]);
		expect(notices.some(message => message.includes("injected flush failure"))).toBe(true);
		// No rollback: live context keeps the projected overlay while raw history keeps the payload.
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);
		const raw = sessionManager
			.getEntries()
			.find(candidate => candidate.type === "message" && candidate.message.role === "toolResult");
		expect(raw?.type === "message" && raw.message.role === "toolResult" ? raw.message.content : undefined).toEqual([
			{ type: "text", text: BIG_TEXT },
		]);
		expect(
			raw?.type === "message" && raw.message.role === "toolResult" ? raw.message.prunedAt : undefined,
		).toBeUndefined();
		expect(sessionManager.getEntries().filter(entry => entry.type === "tool_result_prune")).toHaveLength(1);
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const reopened = await SessionManager.open(sessionFile, harnessDir().path());
		try {
			const rebuilt = reopened
				.buildSessionContext()
				.messages.find(candidate => candidate.role === "toolResult" && candidate.toolCallId === BIG_CALL_ID);
			expect(rebuilt?.role === "toolResult" ? rebuilt.content : undefined).toEqual([
				{ type: "text", text: USELESS_NOTICE },
			]);
		} finally {
			await reopened.close();
		}
	});

	/** Advisor enabled; `reviewedTurn` runs a real primary turn (advisor delta + prune pass). */
	function advisorSetup() {
		const harness = setup();
		harness.session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(harness.session.setAdvisorEnabled(true)).toBe(true);
		const reviewedTurn = async (text: string) => {
			await harness.session.agent.prompt(text);
			await harness.session.waitForIdle();
			expect(await harness.session.waitForAdvisorCatchup(2_000)).toBe(true);
		};
		/** The advisor kept its own history and was not re-sent (or re-primed with) the transcript. */
		const expectIncrementalReview = async (text: string) => {
			expect(await prefixResets(() => reviewedTurn(text))).toBe(0);
			const request = JSON.stringify(harness.advisorModel.calls.at(-1)?.context.messages);
			expect(request).toContain(ADVISOR_REPLY);
			expect(request).not.toContain(FIRST_PROMPT);
		};
		return { ...harness, reviewedTurn, expectIncrementalReview };
	}

	// Context rebuilds hand the advisor equal clones; the comparison falls through to the pruned content's fingerprint.
	it.each([false, true])("reviews the step after a prune incrementally (equal clone: %p)", async clone => {
		const { session, reviewedTurn, expectIncrementalReview } = advisorSetup();
		await reviewedTurn("turn one");
		expect(resultText(session.agent.state.messages)).toBe(USELESS_NOTICE);
		if (clone) session.agent.replaceMessages(structuredClone(session.agent.state.messages));
		await expectIncrementalReview("turn two");
	});

	it("keeps the advisor's context across two prunes while the eval state message keeps its slot", async () => {
		const { session, reviewedTurn, expectIncrementalReview } = advisorSetup();
		// An `eval` call makes the next display rebuild append an `eval-state-context` snapshot at the tail.
		await commitTurn(session, [
			assistantMessage([{ type: "toolCall", id: "call-eval", name: "eval", arguments: { code: "1 + 1" } }]),
			toolResult("call-eval", "eval", "2"),
			say("Evaluated."),
		]);
		const evalSlots = () =>
			session.agent.state.messages.flatMap((message, index) =>
				message.role === "custom" && message.customType === "eval-state-context" ? [index] : [],
			);
		const slot = session.agent.state.messages.length - 1;
		expect(evalSlots()).toEqual([slot]);
		await reviewedTurn("turn one");

		// Second prune: the persisted snapshot stays where it was sent; no copy moves to the tail.
		await commitTurn(session, [
			grepCall("call-big-2", "FIXME"),
			toolResult("call-big-2", "grep", "other line\n".repeat(20000), true),
			say("Nothing there either."),
		]);
		expect(evalSlots()).toEqual([slot]);
		await expectIncrementalReview("turn two");
	});

	it("still resets when a delivered message the prune did not elide was replaced", async () => {
		const messages: AgentMessage[] = [user("one"), toolResult("call-a", "read", "file body"), user("two")];
		const runtime = runtimeOver(() => messages);
		runtime.onTurnEnd(messages);
		await runtime.waitForCatchup(1_000, 1);
		// The prune elides the result while an unrelated rewrite replaced another delivered message.
		messages[1] = pruned(messages[1]);
		messages[2] = user("two, edited");
		runtime.rebaseDeliveredPrefix("prune-tool-outputs");
		messages.push(user("next step"));

		const resets = await prefixResets(async () => {
			runtime.onTurnEnd(messages);
			await runtime.waitForCatchup(1_000, 1);
		});
		expect(resets).toBe(1);
		runtime.dispose();
	});

	it("re-primes a quarantined review from the pruned transcript, not the pre-prune snapshot", async () => {
		const firstPrompt = Promise.withResolvers<void>();
		const firstPromptStarted = Promise.withResolvers<void>();
		const replay = Promise.withResolvers<string>();
		const result = toolResult("call-big", "grep", "match line\n".repeat(30).trimEnd());
		let current: AgentMessage[] = [user("one"), grepCall("call-big", "TODO"), result];
		let promptCalls = 0;
		// The live session swaps in a new array on every rebuild; mirror that.
		const snapshot = () => current;
		const runtime = runtimeOver(snapshot, async input => {
			if (++promptCalls > 1) return replay.resolve(JSON.stringify(input));
			firstPromptStarted.resolve();
			await firstPrompt.promise;
		});
		runtime.onTurnEnd(current);
		await firstPromptStarted.promise;
		// Queued while the first review still runs, so the quarantine re-primes.
		current = [...current, user("two")];
		runtime.onTurnEnd(current);
		// The prune rebuilds the transcript into a fresh array with the result elided.
		current = current.map(message => (message.role === "toolResult" ? pruned(message) : message));
		runtime.rebaseDeliveredPrefix("prune-tool-outputs");

		firstPrompt.reject(new AdvisorOutputQuarantinedError("quarantined"));
		const replayed = await replay.promise;
		expect(replayed).toContain("⇒ ok · 1 line");
		expect(replayed).not.toContain("30 lines");
		runtime.dispose();
	});
});
