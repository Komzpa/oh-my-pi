import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as dirs from "@oh-my-pi/pi-utils";
import { readModelBlacklist } from "../src/model-blacklist";
import { registerCustomApi, unregisterCustomApis } from "../src/api-registry";
import { __providerInFlightForTesting, configureProviderSlotBroker, stream, streamSimple } from "../src/stream";
import type { Api, AssistantMessage, Context, Model } from "../src/types";
import { transportFetch } from "../src/utils/transport-fetch";
import { AssistantMessageEventStream } from "../src/utils/event-stream";
import { testModel } from "./helpers/uai7";

const api = "blacklist-test" as Api;
const source = "model-blacklist-test";
const context: Context = { systemPrompt: [], messages: [] };
const banned: Model<Api> = testModel({ provider: "canary.provider", id: "convicted", name: "Canary", api });
const allowed: Model<Api> = testModel({ provider: "canary.provider", id: "convicted-small", name: "Canary", api });

function message(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		api,
		provider: model.provider,
		model: model.id,
		timestamp: 1,
		content: [{ type: "text", text: "provider reached" }],
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

describe("owner model blacklist at dispatch", () => {
	let dir: string;
	let calls: string[];
	let rootSpy: { mockRestore(): void };
	let previousBroker: ReturnType<typeof __providerInFlightForTesting.getBroker>;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-blacklist-"));
		rootSpy = spyOn(dirs, "getBaseConfigRoot").mockReturnValue(dir);
		previousBroker = __providerInFlightForTesting.getBroker();
		configureProviderSlotBroker(undefined);
		calls = [];
		registerCustomApi(
			api,
			model => {
				calls.push(model.id);
				const events = new AssistantMessageEventStream();
				queueMicrotask(() => events.push({ type: "done", reason: "stop", message: message(model) }));
				return events;
			},
			source,
		);
	});
	afterEach(() => {
		unregisterCustomApis(source);
		configureProviderSlotBroker(previousBroker);
		rootSpy.mockRestore();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	function ban(): void {
		fs.writeFileSync(
			path.join(dir, "model-blacklist.json"),
			JSON.stringify({ "canary.provider/convicted": "fabricated verification" }),
		);
	}

	test("repeated dispatch checks reuse unchanged policy but observe replacement, removal and malformed edits", () => {
		ban();
		const read = spyOn(fs, "readFileSync");
		try {
			for (let i = 0; i < 100; i++) expect(() => streamSimple(banned, context)).toThrow("blacklisted");
			expect(read.mock.calls.filter(([file]) => file === path.join(dir, "model-blacklist.json"))).toHaveLength(1);
			const file = path.join(dir, "model-blacklist.json");
			fs.writeFileSync(`${file}.tmp`, JSON.stringify({ "canary.provider/convicted-small": "new reason" }));
			fs.renameSync(`${file}.tmp`, file);
			expect(readModelBlacklist().get("canary.provider/convicted-small")).toBe("new reason");
			fs.writeFileSync(file, "{");
			expect(() => readModelBlacklist()).toThrow("Cannot read model blacklist");
			fs.unlinkSync(file);
			expect(readModelBlacklist().size).toBe(0);
		} finally {
			read.mockRestore();
		}
	});

	test("banned models never reach either dispatch entry point, while the neighboring model works", async () => {
		ban();
		expect(() => stream(banned, context)).toThrow("fabricated verification");
		expect(() => streamSimple(banned, context)).toThrow("blacklisted");
		const result = await streamSimple(allowed, context).result();
		expect(result.content).toEqual([{ type: "text", text: "provider reached" }]);
		expect(calls).toEqual(["convicted-small"]);
	});

	test("a newly written ban also stops a previously selected model without restarting", async () => {
		await streamSimple(banned, context).result();
		ban();
		expect(() => streamSimple(banned, context)).toThrow("blacklisted");
		expect(calls).toEqual(["convicted"]);
	});

	for (const dispatch of [stream, streamSimple]) {
		test(`${dispatch.name} rechecks a ban written while resolving headers`, async () => {
			const model = {
				...banned,
				resolveHeaders: async () => {
					ban();
					return {};
				},
			};
			await expect(dispatch(model, context).result()).rejects.toThrow("blacklisted");
			expect(calls).toEqual([]);
		});
	}

	for (const dispatch of [stream, streamSimple]) {
		test(`${dispatch.name} rechecks a ban written while acquiring a permit`, async () => {
			configureProviderSlotBroker({
				async acquire() {
					ban();
					return () => {};
				},
			});
			const result = dispatch(banned, context, { maxInFlightRequests: { "canary.provider": 1 } });
			await expect(result.result()).rejects.toThrow("blacklisted");
			expect(calls).toEqual([]);
		});
	}

	test("rechecks a ban written while resolving credentials", async () => {
		const result = streamSimple(banned, context, {
			apiKey: async () => {
				ban();
				return "fixture-only";
			},
		});
		await expect(result.result()).rejects.toThrow("blacklisted");
		expect(calls).toEqual([]);
	});

	test("HTTP retries and delayed preparation cannot send a newly banned request", async () => {
		let httpCalls = 0;
		const fetch = transportFetch(banned, async () => {
			httpCalls++;
			return new Response("ok");
		});
		await fetch("http://127.0.0.1/inference", { method: "POST" });
		ban();
		await expect(fetch("http://127.0.0.1/inference", { method: "POST" })).rejects.toThrow("blacklisted");
		expect(httpCalls).toBe(1);
		const neighboring = transportFetch(allowed, async () => new Response("allowed"));
		expect(await (await neighboring("http://127.0.0.1/inference")).text()).toBe("allowed");
	});

	test("a malformed policy fails closed instead of silently restoring access", () => {
		fs.writeFileSync(path.join(dir, "model-blacklist.json"), "{");
		expect(() => streamSimple(banned, context)).toThrow("Cannot read model blacklist");
		expect(calls).toEqual([]);
	});

	test("blank reasons cannot silently disable a policy entry", () => {
		fs.writeFileSync(path.join(dir, "model-blacklist.json"), '{"canary.provider/convicted":""}');
		expect(() => streamSimple(banned, context)).toThrow("nonblank reason");
		expect(calls).toEqual([]);
	});
});
