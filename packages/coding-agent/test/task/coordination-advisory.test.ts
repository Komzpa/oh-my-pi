import { describe, expect, it } from "bun:test";
import { buildCoordinationAdvisory, composeSpawnAdvisory } from "@oh-my-pi/pi-coding-agent/task";
import type { TaskItem } from "@oh-my-pi/pi-coding-agent/task/task-details";

const item: TaskItem = { task: "do the thing" };

describe("buildCoordinationAdvisory", () => {
	it.each([
		[[item, item], true, true, true],
		[[item], true, true, false], // a single spawn
		[[item, item], false, true, false], // no spawn capacity
	])("advises for %p items (capacity=%p, messaging=%p): %p", (items, capacity, messaging, advises) => {
		expect(buildCoordinationAdvisory(items, capacity, messaging) !== undefined).toBe(advises);
	});

	it("keeps writer ownership guidance when messaging is unavailable", () => {
		expect(buildCoordinationAdvisory([item, item], true, false)).toBe(
			buildCoordinationAdvisory([item, item], true, true),
		);
	});
});

describe("composeSpawnAdvisory", () => {
	const fanout = { agents: ["task", "task"], items: [item, item], depthCapacity: true };

	it("adds peer coordination only while siblings still run asynchronously", () => {
		const noMessaging = composeSpawnAdvisory({ ...fanout, ircEnabled: false, willRunAsync: true });
		expect(noMessaging).toBeDefined();
		expect(composeSpawnAdvisory({ ...fanout, ircEnabled: true, willRunAsync: true })).toEqual(noMessaging);
		expect(composeSpawnAdvisory({ ...fanout, ircEnabled: true, willRunAsync: false })).not.toEqual(noMessaging);
	});

	it("returns no advisory for a single specialist or exhausted spawn capacity", () => {
		const live = { ircEnabled: true, willRunAsync: true };
		expect(
			composeSpawnAdvisory({ agents: ["reviewer"], items: [item], depthCapacity: true, ...live }),
		).toBeUndefined();
		expect(composeSpawnAdvisory({ ...fanout, depthCapacity: false, ...live })).toBeUndefined();
	});
});

describe("coordination advisory ownership guidance", () => {
	it("requires resolving writer scope overlap before dispatch", () => {
		const advisory = buildCoordinationAdvisory([item, item], true, true);
		expect(advisory).toContain(
			"Before dispatching another writer, resolve any overlap with a running writer's declared resource scope.",
		);
		expect(advisory).toContain("Peer messages or promises to wait inside the new worker do not release that scope.");
		expect(advisory).toContain("Establish disjoint ownership or wait for the holder to finish and release it;");
		expect(advisory).toContain("use a separately prepared checkout only where permitted.");
	});

	it("no longer suggests messaging peers before editing shared files", () => {
		const advisory = buildCoordinationAdvisory([item, item], true, true) ?? "";
		expect(advisory).not.toContain("have them message each other");
		expect(advisory).not.toContain("before editing shared files");
	});
});
