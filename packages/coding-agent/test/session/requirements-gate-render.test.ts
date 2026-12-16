import { expect, it } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import {
	createRequirementCandidates,
	evaluateRequirementDoneGate,
	formatDoneGateRefusal,
} from "../../src/tools/requirements-ledger";
import "../../src/ui/styles/tools/todo";
import { todoPresenter } from "../../src/ui/tools/todo";
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { plainToolRows } from "../ui/tools/screens";

it("keeps the R92 classify action visible in the collapsed Todo error card", async () => {
	const requirements = createRequirementCandidates([], ["Handle the sweep"], "2026-10-24T00:00:00.000Z");
	requirements[0]!.id = "R92";
	const issues = await evaluateRequirementDoneGate(requirements, ["Close sweep"], async () => ({
		head: null,
		dirty: false,
	}));
	const refusal = formatDoneGateRefusal(issues);
	const firstLine = refusal.split("\n")[0]!;
	expect(firstLine.length).toBeLessThanOrEqual(100);
	expect(firstLine).toContain("R92");
	expect(firstLine).toMatch(/classify/i);
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "todo-1",
		name: "todo",
		presenter: todoPresenter,
		args: { op: "done", task: "Close sweep" },
	});
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text: refusal }], isError: true }, false);
	const rendered = plainToolRows(call, env, 110);
	expect(rendered.join("\n")).toContain(firstLine);
	expect(rendered.every(line => Bun.stringWidth(line) <= 110)).toBe(true);
});
