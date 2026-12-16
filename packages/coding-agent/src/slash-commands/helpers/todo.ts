import { errorMessage } from "@oh-my-pi/pi-utils";
import type { TodoItem, TodoPersistedEdit, TodoPhase } from "../../tools/details/todo";
import {
	getCompletionTargets,
	getRequirementRowArtifact,
	getTodoRowChanges,
	applyOpsToPhases,
	buildTodoOpPersistedEdit,
	getLatestTodoPhasesFromEntries,
	getLatestTodoSnapshotIdentity,
	formatTodoView,
	markdownToPhases,
	preserveTodoMetadata,
	phasesToMarkdown,
	resolveTodoMarkdownPath,
	USER_TODO_EDIT_CUSTOM_TYPE,
	getLiveTodoBranchEntries,
} from "../../tools/todo";
import {
	appendRequirementsSnapshot,
	evaluateRequirementDoneGate,
	formatDoneGateRefusal,
	getLatestRequirements,
	getPersistedRequirementAuditRejections,
	invalidateStaleRequirementVerdicts,
	parseRequirementsLedger,
} from "../../tools/requirements-ledger";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime } from "../types";
import { commandConsumed, parseSubcommand, usage } from "./parse";

type TodoMutationVerb = "done" | "drop" | "rm";

interface TodoTaskMatch {
	task: TodoItem;
	phase: TodoPhase;
}

export function tokenize(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inQuote = false;
	for (let index = 0; index < input.length; index++) {
		const ch = input[index];
		if (ch === "\\" && index + 1 < input.length) {
			current += input[++index];
			continue;
		}
		if (ch === '"') {
			inQuote = !inQuote;
			continue;
		}
		if (!inQuote && /\s/.test(ch)) {
			if (current) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current) tokens.push(current);
	return tokens;
}

export function titleCaseWords(text: string): string {
	return text
		.split(/\s+/)
		.filter(Boolean)
		.map(word => word[0].toUpperCase() + word.slice(1))
		.join(" ");
}

/** Capitalize first letter only — keeps acronyms / casing in the rest of the sentence intact. */
export function titleCaseSentence(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return trimmed;
	return trimmed[0].toUpperCase() + trimmed.slice(1);
}

export function findPhaseFuzzy(phases: TodoPhase[], query: string): TodoPhase | undefined {
	const normalizedQuery = query.trim().toLowerCase();
	if (!normalizedQuery) return undefined;
	const exact = phases.find(phase => phase.name.toLowerCase() === normalizedQuery);
	if (exact) return exact;
	const prefixMatches = phases.filter(phase => phase.name.toLowerCase().startsWith(normalizedQuery));
	if (prefixMatches.length === 1) return prefixMatches[0];
	const substringMatches = phases.filter(phase => phase.name.toLowerCase().includes(normalizedQuery));
	if (substringMatches.length === 1) return substringMatches[0];
	return undefined;
}

export function findTaskFuzzy(phases: TodoPhase[], query: string): TodoTaskMatch | undefined {
	const normalizedQuery = query.trim().toLowerCase();
	if (!normalizedQuery) return undefined;
	const all = phases.flatMap(phase => phase.tasks.map(task => ({ task, phase })));
	const exact = all.find(match => match.task.content.toLowerCase() === normalizedQuery);
	if (exact) return exact;
	const matches = all.filter(match => match.task.content.toLowerCase().includes(normalizedQuery));
	if (matches.length === 1) return matches[0];
	const active = matches.filter(match => match.task.status === "in_progress" || match.task.status === "pending");
	if (active.length === 1) return active[0];
	return undefined;
}

function currentPhases(runtime: SlashCommandRuntime): TodoPhase[] {
	const entries = getLiveTodoBranchEntries(runtime.sessionManager);
	// A saved snapshot with zero live phases is authoritative (all rows
	// archived); only an entirely absent transcript falls back to session state.
	if (getLatestTodoSnapshotIdentity(entries) !== undefined) return getLatestTodoPhasesFromEntries(entries);
	return runtime.session.getTodoPhases();
}

function commitTodos(runtime: SlashCommandRuntime, phases: TodoPhase[], edit?: TodoPersistedEdit): void {
	runtime.session.setTodoPhases(phases);
	runtime.sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, edit ? { edit } : { phases });
}

async function completionRefusal(
	runtime: SlashCommandRuntime,
	current: TodoPhase[],
	selector: { task?: string; phase?: string; items?: string[] },
): Promise<string | undefined> {
	const errors: string[] = [];
	const targets = getCompletionTargets(current, selector, errors);
	if (errors.length > 0) return undefined;
	const branch = runtime.sessionManager.getBranch();
	const requirements = getLatestRequirements(branch);
	if (requirements.length === 0) return undefined;
	const phasesSnapshot = JSON.stringify(current);
	const requirementsSnapshot = JSON.stringify(requirements);
	const changes = getTodoRowChanges(branch);
	const open = await evaluateRequirementDoneGate(
		requirements,
		targets.map(target => target.content),
		async (row, receipt) => ({
			...(await getRequirementRowArtifact(
				{
					cwd: runtime.sessionManager.getCwd(),
					sessionManager: runtime.sessionManager,
					receipt,
					signal: runtime.signal,
				},
				row,
				current,
			)),
			lastChange: changes.get(row),
		}),
		getPersistedRequirementAuditRejections(branch, runtime.sessionManager.getHeader()?.id ?? null),
		new Set(),
		new Set(
			current.flatMap(phase => phase.tasks.filter(task => task.status !== "abandoned").map(task => task.content)),
		),
	);
	if (
		JSON.stringify(currentPhases(runtime)) !== phasesSnapshot ||
		JSON.stringify(getLatestRequirements(runtime.sessionManager.getBranch())) !== requirementsSnapshot
	)
		return "TODO or requirement evidence changed while the audit check was running; no change was applied. Retry against the current state.";
	const invalidated = invalidateStaleRequirementVerdicts(requirements, open);
	if (
		invalidated.some((requirement, index) => requirement !== requirements[index]) &&
		parseRequirementsLedger({ version: 1, requirements: invalidated })
	) {
		appendRequirementsSnapshot(
			{ appendEntry: (customType, data) => runtime.sessionManager.appendCustomEntry(customType, data) },
			invalidated,
		);
	}
	return open.every(item => item.issues.length === 0) ? undefined : formatDoneGateRefusal(open);
}

async function removalRefusal(
	runtime: SlashCommandRuntime,
	current: TodoPhase[],
	next: TodoPhase[],
): Promise<string | undefined> {
	const remaining = new Set(next.flatMap(phase => phase.tasks.map(task => task.content)));
	const existing = new Map(current.flatMap(phase => phase.tasks.map(task => [task.content, task] as const)));
	const removed = [
		...new Set(
			getLatestRequirements(runtime.sessionManager.getBranch())
				.filter(requirement => requirement.classification === "linked")
				.flatMap(requirement => requirement.rows.filter(row => existing.has(row) && !remaining.has(row))),
		),
	];
	const unfinished = removed.find(row => existing.get(row)?.status !== "completed");
	if (unfinished)
		return `Cannot remove unfinished requirement-linked TODO row ${JSON.stringify(unfinished)}. Complete and audit it first, or relink its requirement to a replacement row.`;
	const newlyCompleted = next
		.flatMap(phase => phase.tasks)
		.filter(
			task =>
				task.status === "completed" &&
				existing.has(task.content) &&
				existing.get(task.content)?.status !== "completed",
		)
		.map(task => task.content);
	const audited = [...new Set([...removed, ...newlyCompleted])];
	if (audited.length === 0) return undefined;
	return await completionRefusal(runtime, current, { items: audited });
}
const TODO_HELP_TEXT = [
	"Usage: /todo <verb> [args]",
	"  /todo                              Show open todos (status, owner, ETA, critical)",
	"  /todo all                          Show every todo, closed ones included",
	"  /todo edit                         (TUI only) open in $EDITOR",
	"  /todo copy                         Print todos as Markdown",
	"  /todo expand                       (TUI only) expand the sticky HUD",
	"  /todo collapse                     (TUI only) collapse the sticky HUD",
	"  /todo export [<path>]              Write todos to file (default: TODO.md)",
	"  /todo import [<path>]              Replace todos from file (default: TODO.md)",
	"  /todo append [<phase>] <task...>   Append a task",
	"  /todo start  <task>                Mark task in_progress (fuzzy match)",
	"  /todo done   [<task|phase>]        Mark task/phase/all completed",
	"  /todo drop   [<task|phase>]        Mark task/phase/all abandoned",
	"  /todo rm     [<task|phase>]        Remove task/phase/all",
].join("\n");

async function handleTodoExportCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const phases = currentPhases(runtime);
	if (phases.length === 0) {
		await runtime.output("No todos to export.");
		return;
	}
	let target: string;
	try {
		target = resolveTodoMarkdownPath(restArgs, runtime.sessionManager.getCwd());
		await Bun.write(target, phasesToMarkdown(phases));
	} catch (err) {
		return usage(`Failed to write todos: ${errorMessage(err)}`, runtime);
	}
	await runtime.output(`Wrote todos to ${target}`);
}

async function handleTodoImportCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const current = currentPhases(runtime);
	const beforeSnapshot = JSON.stringify(current);
	let target: string;
	let content: string;
	try {
		target = resolveTodoMarkdownPath(restArgs, runtime.sessionManager.getCwd());
		content = await Bun.file(target).text();
	} catch (err) {
		return usage(`Failed to read todos: ${errorMessage(err)}`, runtime);
	}
	const { phases, errors } = markdownToPhases(content);
	if (errors.length > 0) return usage(`Could not parse ${target}:\n  ${errors.join("\n  ")}`, runtime);
	if (JSON.stringify(currentPhases(runtime)) !== beforeSnapshot) {
		return usage(
			"The TODO list changed during import; no change was applied. Retry against the current list.",
			runtime,
		);
	}
	const preserved = preserveTodoMetadata(current, phases);
	const refusal = await removalRefusal(runtime, current, preserved);
	if (refusal) return usage(refusal, runtime);
	if (JSON.stringify(currentPhases(runtime)) !== beforeSnapshot) {
		return usage(
			"The TODO list changed during import; no change was applied. Retry against the current list.",
			runtime,
		);
	}
	commitTodos(runtime, preserved);
	const taskCount = preserved.reduce((sum, phase) => sum + phase.tasks.length, 0);
	await runtime.output(`Imported ${phases.length} phase(s), ${taskCount} task(s) from ${target}.`);
}

async function handleTodoAppendCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const tokens = tokenize(restArgs);
	if (tokens.length === 0) return usage("Usage: /todo append [<phase>] <task...>", runtime);
	const phaseName = tokens.length === 1 ? undefined : tokens[0];
	const content = titleCaseSentence(tokens.length === 1 ? tokens[0]! : tokens.slice(1).join(" "));
	const next = currentPhases(runtime).map(phase => ({ ...phase, tasks: phase.tasks.slice() }));
	let targetPhase = phaseName ? findPhaseFuzzy(next, phaseName) : next.at(-1);
	if (!targetPhase) {
		targetPhase = { name: phaseName ? titleCaseWords(phaseName) : "Todos", tasks: [] };
		next.push(targetPhase);
	}
	targetPhase.tasks.push({ content, status: "pending" });
	commitTodos(
		runtime,
		next,
		buildTodoOpPersistedEdit("append", { op: "append", phase: targetPhase.name, items: [content] }),
	);
	await runtime.output(`Appended to ${targetPhase.name}: ${content}`);
}

async function handleTodoStartCommand(restArgs: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (!restArgs) return usage("Usage: /todo start <task>", runtime);
	const current = currentPhases(runtime);
	const hit = findTaskFuzzy(current, tokenize(restArgs).join(" ") || restArgs);
	if (!hit) return usage(`No task matched "${restArgs}". Use /todo to list current tasks.`, runtime);
	const op = { op: "start" as const, task: hit.task.content };
	const { phases } = applyOpsToPhases(current, [op]);
	commitTodos(runtime, phases, buildTodoOpPersistedEdit("start", op));
	await runtime.output(`Started: ${hit.task.content}`);
}

const MUTATION_LABELS: Record<TodoMutationVerb, { all: string; task: string; phase: (name: string) => string }> = {
	done: {
		all: "Marked all tasks completed.",
		task: "Marked completed",
		phase: name => `Marked phase ${name} completed.`,
	},
	drop: {
		all: "Marked all tasks abandoned.",
		task: "Marked abandoned",
		phase: name => `Marked phase ${name} abandoned.`,
	},
	rm: { all: "Cleared all todos.", task: "Removed", phase: name => `Removed phase: ${name}` },
};

async function handleTodoMutationCommand(
	verb: TodoMutationVerb,
	restArgs: string,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const current = currentPhases(runtime);
	const labels = MUTATION_LABELS[verb];
	const target = restArgs.trim();
	const beforeSnapshot = JSON.stringify(current);
	const taskHit = target ? findTaskFuzzy(current, target) : undefined;
	const phaseHit = target && !taskHit ? findPhaseFuzzy(current, target) : undefined;
	const selector = taskHit
		? { task: taskHit.task.content }
		: phaseHit
			? { phase: phaseHit.name }
			: { items: current.flatMap(phase => phase.tasks.map(task => task.content)) };
	if (!target || taskHit || phaseHit) {
		const refusal =
			verb === "done"
				? await completionRefusal(runtime, current, selector)
				: verb === "rm"
					? await removalRefusal(runtime, current, applyOpsToPhases(current, [{ op: verb, ...selector }]).phases)
					: undefined;
		if (refusal) return usage(refusal, runtime);
		if (JSON.stringify(currentPhases(runtime)) !== beforeSnapshot) {
			return usage(
				"The TODO list changed while the audit check was running; no change was applied. Retry against the current list.",
				runtime,
			);
		}
	}
	const commit = async (phases: TodoPhase[], message: string, edit?: TodoPersistedEdit): Promise<undefined> => {
		commitTodos(runtime, phases, edit);
		await runtime.output(message);
	};
	if (!target) {
		if (verb === "rm") {
			return commit([], labels.all, buildTodoOpPersistedEdit("rm", { op: "rm" }));
		}
		// The tool refuses a bare done/drop so the model names its rows; the user's command names
		// every open row explicitly.
		const items = current
			.flatMap(phase => phase.tasks)
			.filter(task => task.status !== "completed" && task.status !== "abandoned")
			.map(task => task.content);
		if (items.length === 0) {
			await runtime.output("No open tasks.");
			return;
		}
		const op = { op: verb, items };
		const { phases, errors } = applyOpsToPhases(current, [op]);
		if (errors.length > 0) return usage(errors.join("; "), runtime);
		return commit(phases, labels.all, buildTodoOpPersistedEdit(verb, op));
	}
	if (taskHit) {
		const op = { op: verb, task: taskHit.task.content };
		const { phases } = applyOpsToPhases(current, [op]);
		return commit(phases, `${labels.task}: ${taskHit.task.content}`, buildTodoOpPersistedEdit(verb, op));
	}
	if (phaseHit) {
		const op = { op: verb, phase: phaseHit.name };
		const { phases } = applyOpsToPhases(current, [op]);
		return commit(phases, labels.phase(phaseHit.name), buildTodoOpPersistedEdit(verb, op));
	}
	return usage(`No task or phase matched "${target}".`, runtime);
}

async function dispatchTodo(trimmed: string, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	if (!trimmed || trimmed.toLowerCase() === "all") {
		const phases = currentPhases(runtime);
		await runtime.output(
			phases.length === 0
				? "No todos. Use /todo append <task> to start one."
				: formatTodoView(phases, { all: trimmed.toLowerCase() === "all" }),
		);
		return;
	}
	const { verb, rest } = parseSubcommand(trimmed);
	switch (verb) {
		case "copy": {
			const phases = currentPhases(runtime);
			const markdown = phases.length === 0 ? "" : phasesToMarkdown(phases, { metadata: false }).trimEnd();
			await runtime.output(`Copy not available in ACP mode; printing instead:\n\n${markdown || "No todos."}`);
			return;
		}
		case "export":
			return handleTodoExportCommand(rest, runtime);
		case "import":
			return handleTodoImportCommand(rest, runtime);
		case "append":
			return handleTodoAppendCommand(rest, runtime);
		case "start":
			return handleTodoStartCommand(rest, runtime);
		case "done":
		case "drop":
		case "rm":
			return handleTodoMutationCommand(verb, rest, runtime);
		case "edit":
			return usage(
				"/todo edit requires the TUI editor; use /todo export then /todo import for non-interactive edits.",
				runtime,
			);
		case "expand":
		case "collapse":
			return usage(`/todo ${verb} controls the interactive HUD and is unavailable in this mode.`, runtime);
		case "help":
		case "?":
			await runtime.output(TODO_HELP_TEXT);
			return;
		default:
			return usage("Unknown /todo subcommand. Use append, start, done, drop, rm, copy, export, import.", runtime);
	}
}

/** ACP/text-mode `/todo` handler. Shared by both dispatchers via the spec. */
export async function handleTodoAcp(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	return (await dispatchTodo(command.args.trim(), runtime)) ?? commandConsumed();
}
