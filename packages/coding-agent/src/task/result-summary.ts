/**
 * Model-facing `<task-result>` envelope for a settled subagent run.
 *
 * Rendered by the task tool for spawn results and by the IRC wake-turn relay
 * when a woken subagent re-yields, so a parent reads the same shape (status,
 * preview, `agent://` pointer) regardless of which path delivered it.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import taskSummaryTemplate from "../prompts/tools/task-summary.md" with { type: "text" };
import { AgentRegistry, isResumable } from "../registry/agent-registry";
import { ASYNC_INLINE_RESULT_MAX_CHARS } from "../session/async-job-delivery";
import { escapeHarnessTags } from "../session/harness-tags";
import { formatBytes, formatDuration } from "@oh-my-pi/pi-utils";
import type { SingleResult } from "./task-details";

/**
 * Largest output inlined whole. A cut output costs the parent a
 * `read agent://<id>` turn plus the preview it then holds twice, which parents
 * pay for most outputs past ~8k chars. A background task result arrives as an
 * async follow-up, which cuts anything over {@link ASYNC_INLINE_RESULT_MAX_CHARS};
 * an envelope whose `<error>` or `<merge-summary>` would push it over falls back
 * to the preview instead.
 */
export const INLINE_OUTPUT_CHARS = ASYNC_INLINE_RESULT_MAX_CHARS - 500;
/** Head shown for an output over {@link INLINE_OUTPUT_CHARS}, with a pointer to `agent://<id>`. */
const PREVIEW_CHARS = 5000;

/**
 * Preview text for a child result. Falls back to "(no output)" — annotated
 * with the request count when the child actually did work, so the parent can
 * tell a no-op child from one that burned requests before being cancelled.
 */
export function formatResultOutputFallback(result: Pick<SingleResult, "output" | "stderr" | "requests">): string {
	const base = result.output.trim() || result.stderr.trim();
	if (base) return base;
	return result.requests > 0 ? `(no output) after ${result.requests} req` : "(no output)";
}

/**
 * Authored task failure check shared by the task writer and the requirements
 * ledger: a missing result, a tool-level error, an abort, a non-zero exit, or
 * a runner error all mean the work needs recovery, never "completed".
 */
export function isFailedTaskSingleResult(
	result: { isError?: boolean },
	singleResult?: { aborted?: boolean; exitCode?: number; error?: unknown },
): boolean {
	return (
		result.isError === true ||
		!singleResult ||
		(singleResult.aborted ?? false) ||
		singleResult.exitCode !== 0 ||
		singleResult.error !== undefined
	);
}

/**
 * Head of `output` that fits the inline budget. Prefers a line boundary so a
 * markdown preview does not end mid-row, but falls back to a hard cut when the
 * only boundary is near the start (pretty-printed JSON whose second line is
 * one huge string would otherwise preview as a lone `{`).
 */
function previewHead(output: string): string {
	const slice = output.slice(0, PREVIEW_CHARS);
	const lastNewline = slice.lastIndexOf("\n");
	return lastNewline >= PREVIEW_CHARS / 2 ? slice.slice(0, lastNewline) : slice;
}

function formatRetainedBackgroundJob(job: NonNullable<SingleResult["retainedBackgroundJobs"]>[number]): string {
	const details = [`type=${job.type}`, `status=${job.status}`];
	if (job.pid !== undefined) details.push(`pid=${job.pid}`);
	if (job.label) details.push(`label=${job.label}`);
	if (job.agentId) details.push(`agent=${job.agentId}`);
	return `- ${job.id} (${details.join(", ")})`;
}

/** Render the `<task-result>` envelope for a settled run. */
export function formatTaskResultSummary(
	result: SingleResult,
	options: { totalDurationMs: number; mergeSummary?: string },
): string {
	const status = result.aborted
		? "cancelled"
		: result.exitCode === 0 && result.error
			? "merge failed"
			: result.exitCode === 0
				? "completed"
				: `failed (exit ${result.exitCode})`;
	const output = formatResultOutputFallback(result);
	// The preview prefers `output` over `stderr`, so a run that failed after
	// streaming prose (provider stream error, missing yield) would otherwise
	// show only the half-written text and no reason. Aborts carry their own
	// <abort-reason>; an empty output already previews the error itself.
	const error = result.exitCode !== 0 && !result.aborted && result.output.trim().length > 0 ? result.error : undefined;
	const outputCharCount = result.outputMeta?.charCount ?? output.length;
	// A stopped agent stays messageable; tell the parent so it can resume via
	// irc instead of redoing the work. Isolated runs are parked without a
	// reviver (their worktree is gone), so they must not read as resumable.
	const resumable = result.aborted && !result.isolated && isResumable(AgentRegistry.global().get(result.id));
	// Abandonment must be visible on a successful run too: `stderr` is not
	// shown for completed results, so it rides in the envelope itself.
	const abandonedJobIds = result.abandonedJobs?.map(job => escapeHarnessTags(job.id)).join(", ");
	const render = (truncated: boolean): string =>
		prompt.render(taskSummaryTemplate, {
			abandonedJobIds,
			agentName: result.agent,
			id: result.id,
			status,
			model: result.resolvedModel,
			fallback: result.resolvedModelIsFallback === true,
			duration: formatDuration(options.totalDurationMs),
			abortReason: result.aborted ? escapeHarnessTags(result.abortReason ?? "") || undefined : undefined,
			error: error === undefined ? undefined : escapeHarnessTags(error),
			resumable,
			deconfliction: result.deconfliction?.length
				? escapeHarnessTags(JSON.stringify(result.deconfliction))
				: undefined,
			preview: escapeHarnessTags(truncated ? previewHead(output) : output),
			truncated,
			meta: result.outputMeta
				? {
						lineCount: result.outputMeta.lineCount,
						charSize: formatBytes(result.outputMeta.charCount),
					}
				: undefined,
			retainedBackgroundJobs: result.retainedBackgroundJobs?.length
				? escapeHarnessTags(result.retainedBackgroundJobs.map(formatRetainedBackgroundJob).join("\n"))
				: undefined,
			mergeSummary: options.mergeSummary === undefined ? "" : escapeHarnessTags(options.mergeSummary),
			handedOffJobs: result.handedOffJobs?.map(job => ({
				...job,
				label: escapeHarnessTags(job.label),
				deadline: job.deadlineAt !== undefined ? new Date(job.deadlineAt).toISOString() : undefined,
			})),
		});
	if (result.outputPath === undefined) return render(false);
	if (outputCharCount > INLINE_OUTPUT_CHARS) return render(true);
	const whole = render(false);
	return whole.length > ASYNC_INLINE_RESULT_MAX_CHARS && outputCharCount > PREVIEW_CHARS ? render(true) : whole;
}
