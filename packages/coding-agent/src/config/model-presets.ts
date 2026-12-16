/**
 * Model presets: named sets of role assignments (`modelRoles`) and a
 * `defaultThinkingLevel`, saved and switched to by name.
 *
 * Presets persist to the global config (`modelPresets.<name>`); a project config
 * may also define presets, which are listed and applied but never copied into
 * the global file.
 *
 * A session is on a preset by name, recorded in its session file
 * (`SessionModelPreset`): the preset's roles, as it is defined now, override
 * `modelRoles` from config, so a preset edit reaches the session while a switch
 * in another session does not. A role or `defaultThinkingLevel` edit made while
 * on it (the model hub, `/settings`, `cfg://`) stays the session's own until
 * `/modelpreset save` writes it back. `modelPreset` in config names the preset
 * new sessions start on: the last one switched to, until `/modelpreset clear`.
 *
 * A preset may also carry a `settings` map (registered setting id → value). With
 * `scope: "session"` the roles, `defaultThinkingLevel` and `settings` are written
 * as runtime overrides of the session {@link Settings} only: no configuration file is written,
 * subagents spawned afterwards read them through their settings overlay, and
 * {@link clearSessionModelPreset} puts back exactly what the overrides displaced.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { AUTO_THINKING, automaticThinkingLevel, parseConfiguredThinkingLevel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import { errorMessage, isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../session/agent-session";
import { cfgDefaultThinkingLevel } from "../session/settings";
import {
	normalizeModelPatternList,
	pickDefaultAvailableModel,
	resolveExplicitModelRole,
	resolveModelRoleValue,
	scopeAllowList,
} from "./model-resolver";
import {
	cfgModelPreset,
	cfgModelPresets,
	cfgModelRoles,
	hasSessionModelPresetEdits,
	type ModelPreset,
	type SessionModelPreset,
} from "./model-settings";
import { type AnySetting, lookup as lookupSetting } from "./registry";
import type { Settings, SettingProvenance } from "./settings";

/** Preset names: a letter, then letters, digits, `-` or `_` (the model hub's role-name rule). */
const PRESET_NAME_PATTERN = /^[a-zA-Z][\w-]*$/;

export function isValidModelPresetName(name: string): boolean {
	return PRESET_NAME_PATTERN.test(name);
}

type PresetLookup = { kind: "found"; preset: ModelPreset } | { kind: "missing" } | { kind: "invalid"; reason: string };

/** Validate one raw `modelPresets` entry; hand-edited config can hold anything. */
function parseModelPreset(raw: unknown): ModelPreset | string {
	if (!isRecord(raw)) return "it is not a mapping";
	const roles = raw.modelRoles;
	if (!isRecord(roles)) return "`modelRoles` is missing or not a mapping";
	const modelRoles: Record<string, string | null> = {};
	for (const role of Object.keys(roles)) {
		const value = roles[role];
		// `null` unsets the role for sessions on the preset, even where config assigns it.
		if (value !== null && (typeof value !== "string" || value.trim() === "")) {
			return `role \`${role}\` is not a model selector`;
		}
		modelRoles[role] = value;
	}
	const extra = raw.settings === undefined ? undefined : parsePresetSettings(raw.settings);
	if (typeof extra === "string") return extra;
	const preset: ModelPreset = { modelRoles };
	if (extra) preset.settings = extra;
	const level = raw.defaultThinkingLevel;
	if (level === undefined) return preset;
	const thinking = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
	if (thinking === undefined || !isDefaultThinkingLevel(thinking)) {
		return "`defaultThinkingLevel` is not a thinking level";
	}
	preset.defaultThinkingLevel = thinking;
	return preset;
}

/** Keys owned by the preset's dedicated fields (or by presets themselves); `settings` may not set them. */
const RESERVED_PRESET_SETTING_IDS = new Set(["modelRoles", "defaultThinkingLevel", "modelPresets"]);

/** Validate a preset's `settings` map against the settings registry; an error string names the first bad entry. */
function parsePresetSettings(raw: unknown): Record<string, unknown> | string {
	if (!isRecord(raw)) return "`settings` is not a mapping";
	const out: Record<string, unknown> = {};
	for (const id of Object.keys(raw)) {
		if (RESERVED_PRESET_SETTING_IDS.has(id)) return `\`settings.${id}\` is set by a dedicated preset field`;
		const setting = lookupSetting(id);
		if (!setting) return `\`settings\` names unknown setting \`${id}\``;
		try {
			setting.assertWritable(raw[id]);
		} catch (error) {
			return `\`settings.${id}\`: ${errorMessage(error)}`;
		}
		out[id] = raw[id];
	}
	return out;
}

function isDefaultThinkingLevel(
	level: ConfiguredThinkingLevel,
): level is NonNullable<ModelPreset["defaultThinkingLevel"]> {
	return level === AUTO_THINKING || THINKING_EFFORTS.some(effort => effort === level);
}

/** Look a preset up whole from the highest layer owning its name — same-name entries never merge. */
export function getModelPreset(settings: Settings, name: string): PresetLookup {
	const owned = settings.getOwnedModelPreset(name);
	if (!owned) return { kind: "missing" };
	const parsed = parseModelPreset(owned.entry);
	return typeof parsed === "string" ? { kind: "invalid", reason: parsed } : { kind: "found", preset: parsed };
}

/** The preset a new session starts on: `modelPreset` from config, while that preset still exists. */
export function defaultSessionModelPreset(settings: Settings): SessionModelPreset | undefined {
	const name = cfgModelPreset.get(settings);
	return name !== undefined && settings.getOwnedModelPreset(name) ? { preset: name } : undefined;
}

/**
 * The preset a starting session goes on: `requested` (`--preset`), else the one its session file
 * `recorded` (`null`: it left its preset with `/modelpreset clear`), else the configured default.
 */
export function startupSessionModelPreset(
	settings: Settings,
	recorded: SessionModelPreset | null | undefined,
	requested: string | undefined,
): SessionModelPreset | undefined {
	if (requested !== undefined) return { preset: requested };
	if (recorded === null) return undefined;
	return recorded ?? defaultSessionModelPreset(settings);
}

/**
 * The session's preset while it decides roles: one that still exists, or one the session holds
 * edits on. A session on a deleted preset with no edits is on config `modelRoles` alone.
 */
export function sessionModelPresetInEffect(settings: Settings): SessionModelPreset | undefined {
	const current = settings.sessionModelPreset;
	if (!current) return undefined;
	return hasSessionModelPresetEdits(current) || settings.getOwnedModelPreset(current.preset) ? current : undefined;
}

/**
 * The effective `defaultThinkingLevel` when the saved preset the session is on sets one: the
 * preset's, unless a `--config` overlay or runtime override above it sets another.
 */
export function sessionModelPresetThinkingLevel(settings: Settings): ConfiguredThinkingLevel | undefined {
	const current = settings.sessionModelPreset;
	if (!current) return undefined;
	if (current.defaultThinkingLevel === undefined) {
		const lookup = getModelPreset(settings, current.preset);
		if (lookup.kind !== "found" || lookup.preset.defaultThinkingLevel === undefined) return undefined;
	}
	return parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings));
}

/**
 * Whether two session model presets put a session on the same roles and thinking level; `null`
 * (recorded as left) and undefined (none) both mean no preset.
 */
export function sameSessionModelPreset(
	a: SessionModelPreset | null | undefined,
	b: SessionModelPreset | null | undefined,
): boolean {
	if (!a || !b) return !a && !b;
	if (a.preset !== b.preset || a.defaultThinkingLevel !== b.defaultThinkingLevel) return false;

	const aRoles = a.roles;
	const bRoles = b.roles;
	if (aRoles === undefined || bRoles === undefined) return aRoles === bRoles;
	const roles = Object.keys(aRoles);
	return roles.length === Object.keys(bRoles).length && roles.every(role => aRoles[role] === bRoles[role]);
}

/**
 * Apply a model hub role edit to a session on a preset: `role` becomes `value` for this session
 * alone (unset when undefined, even where the preset or config assigns it), replacing a launch-flag
 * override of the role, until `/modelpreset save` writes it back. False when no preset is in effect
 * ({@link sessionModelPresetInEffect}): the edit then goes to config.
 */
export function editSessionModelRole(
	settings: Settings,
	session: Pick<AgentSession, "setModelPreset">,
	role: string,
	value: string | undefined,
): boolean {
	const current = sessionModelPresetInEffect(settings);
	if (!current) return false;
	settings.clearModelRoleOverride(role);
	session.setModelPreset({ ...current, roles: { ...current.roles, [role]: value ?? null } });
	return true;
}

/** Saved preset names, sorted; names a `--config`/runtime `null` tombstone hides are left out. */
export function getModelPresetNames(settings: Settings): string[] {
	return Object.keys(cfgModelPresets.get(settings))
		.filter(name => settings.getOwnedModelPreset(name) !== undefined)
		.sort((a, b) => a.localeCompare(b));
}

/** The saved preset the session is on without role edits of its own; undefined when on none, edited, or gone. */
export function findActiveModelPreset(settings: Settings): string | undefined {
	const current = settings.sessionModelPreset;
	if (!current || hasSessionModelPresetEdits(current)) return undefined;
	return getModelPreset(settings, current.preset).kind === "found" ? current.preset : undefined;
}

/**
 * Save `name` in the global config, overwriting a preset of the same name. A session on a preset
 * saves that preset's roles under its own role edits (an unset role as `null`) and the preset's
 * `defaultThinkingLevel`; a session on none saves its effective roles and `defaultThinkingLevel`.
 * Only this entry is written, so presets defined by a project config are never copied globally.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveModelPreset(settings: Settings, name: string): ModelPreset {
	if (!isValidModelPresetName(name)) {
		throw new Error(`Invalid preset name "${name}": use a letter, then letters, digits, - or _`);
	}
	const preset = sessionModelPresetToSave(settings);
	cfgModelPresets.setEntry(settings, name, preset);
	return preset;
}

/**
 * `/modelpreset save`: {@link saveModelPreset}, then put the session on the saved preset. While a
 * layer above global config still defines `name`, the session keeps its roles, edits included,
 * rather than going onto that other preset.
 *
 * @throws Error when `name` is not a valid preset name.
 */
export function saveSessionModelPreset(
	settings: Settings,
	session: Pick<AgentSession, "setModelPreset">,
	name: string,
): { message: string; shadowed: boolean } {
	saveModelPreset(settings, name);
	const outcome = modelPresetSaveOutcome(settings, name);
	if (!outcome.shadowed) session.setModelPreset({ preset: name });
	return outcome;
}

function sessionModelPresetToSave(settings: Settings): ModelPreset {
	const current = sessionModelPresetInEffect(settings);
	if (!current) {
		const modelRoles: Record<string, string> = {};
		for (const [role, selector] of Object.entries(settings.getModelRoles())) {
			if (selector) modelRoles[role] = selector;
		}
		return { modelRoles, defaultThinkingLevel: cfgDefaultThinkingLevel.get(settings) };
	}

	const lookup = getModelPreset(settings, current.preset);
	const base = lookup.kind === "found" ? lookup.preset : undefined;
	const modelRoles = { ...base?.modelRoles, ...current.roles };
	const defaultThinkingLevel = current.defaultThinkingLevel ?? base?.defaultThinkingLevel;
	return defaultThinkingLevel === undefined ? { modelRoles } : { modelRoles, defaultThinkingLevel };
}

export type ModelPresetDeleteResult = "deleted" | "missing" | "project";

/**
 * Delete `name` from the global config. A preset only a project (or `--config`)
 * file defines is reported as `project`: it has to be removed from that file.
 * The same applies when another layer defines the same name: the global entry is
 * removed but the preset keeps listing, so `project` is reported instead of a
 * false `deleted`. Deleting the preset new sessions start on clears `modelPreset`,
 * so a later preset of the same name is not picked up unasked.
 */
export function deleteModelPreset(settings: Settings, name: string): ModelPresetDeleteResult {
	const global = settings.getGlobalSettings().modelPresets;
	if (isRecord(global) && Object.hasOwn(global, name)) {
		cfgModelPresets.setEntry(settings, name, undefined);
		if (settings.getOwnedModelPreset(name)) return "project";
		if (settings.getGlobalSettings().modelPreset === name) cfgModelPreset.unset(settings);
		return "deleted";
	}
	return settings.getOwnedModelPreset(name) ? "project" : "missing";
}

/**
 * Layer above global config that still defines preset `name`, if any — so a
 * global save can warn that the just-saved entry is shadowed and won't apply.
 */
export function modelPresetShadowOwner(
	settings: Settings,
	name: string,
): "runtime" | "overlay" | "project" | undefined {
	const owned = settings.getOwnedModelPreset(name);
	return owned && owned.source !== "global" ? owned.source : undefined;
}

const SOURCE_LABELS: Record<SettingProvenance, string> = {
	env: "environment",
	runtime: "command line",
	overlay: "--config file",
	project: "project config",
	global: "global config",
	default: "default",
};

/** Distinguish a routine save from one that won't take effect because a higher layer still wins. */
export function modelPresetSaveOutcome(settings: Settings, name: string): { message: string; shadowed: boolean } {
	const owner = modelPresetShadowOwner(settings, name);
	if (owner === undefined) return { message: `Saved model preset "${name}"`, shadowed: false };
	return {
		message: `Saved model preset "${name}" to the global config, but the ${SOURCE_LABELS[owner]} still defines a preset of the same name, which takes precedence`,
		shadowed: true,
	};
}

/** Serialize default-role mutations with the model hub's assign/unassign paths. */
let modelRoleMutationTail: Promise<void> = Promise.resolve();
export async function acquireModelRoleMutation(): Promise<() => void> {
	const previous = modelRoleMutationTail;
	const { promise, resolve } = Promise.withResolvers<void>();
	modelRoleMutationTail = previous.then(() => promise);
	await previous;
	return resolve;
}

/** A role whose effective assignment differs from the preset after applying it. */
export interface ModelPresetShadowedRole {
	role: string;
	/** The preset's selector, or undefined when the preset leaves the role unset. */
	expected: string | undefined;
	/** The effective selector that won instead. */
	actual: string | undefined;
	source: SettingProvenance;
}

/** The preset's `defaultThinkingLevel` when a layer above global config still decides the setting. */
export interface ModelPresetShadowedThinking {
	expected: NonNullable<ModelPreset["defaultThinkingLevel"]>;
	/** The effective setting that won instead; the live session still uses `expected`. */
	actual: ModelPreset["defaultThinkingLevel"];
	source: SettingProvenance;
}

export type ModelPresetSwitchResult =
	| {
			kind: "switched";
			model: Model;
			thinkingLevel: ConfiguredThinkingLevel | undefined;
			/** Roles another layer still decides; empty on a clean switch. */
			shadowed: ModelPresetShadowedRole[];
			/** Set when another layer still decides `defaultThinkingLevel`, so it returns on reload. */
			shadowedThinking: ModelPresetShadowedThinking | undefined;
			/** Preset `settings` ids a global switch did not apply (they only apply with `scope: "session"`). */
			skippedSettings: string[];
	  }
	| { kind: "missing" }
	| { kind: "invalid"; reason: string }
	/** Nothing changed: the preset's default model cannot be used right now. */
	| { kind: "unavailable"; reason: string }
	/** The session is on the preset (or on none), but the live model could not be switched. */
	| { kind: "failed"; reason: string };

export type ModelPresetSession = Pick<
	AgentSession,
	| "setModelPreset"
	| "setModel"
	| "setThinkingLevel"
	| "getAvailableModels"
	| "scopedModels"
	| "scopedModelsFromSettings"
	| "refreshScopedModels"
	| "modelRegistry"
> &
	Partial<Pick<AgentSession, "sessionManager">>;

/** Custom session entry recording the session preset in force (`name: null` once cleared). */
export const SESSION_MODEL_PRESET_CUSTOM_TYPE = "session-model-preset";

type SessionPresetRecorder = { appendCustomEntry(customType: string, data?: unknown): string };

function recordSessionModelPreset(recorder: SessionPresetRecorder | undefined, name: string | null): void {
	recorder?.appendCustomEntry(SESSION_MODEL_PRESET_CUSTOM_TYPE, { name });
}

/**
 * Re-apply the session preset recorded in a resumed session's entries (the last record wins; `name: null`
 * means cleared). Writes the runtime overrides only: the session file already holds the live model, and
 * nothing new is recorded. Call before the first turn and before any subagent dispatch.
 *
 * @returns the restored name, or undefined when none was recorded, it was cleared, or the preset is gone/malformed.
 */
export function restoreSessionModelPreset(
	settings: Settings,
	entries: ReadonlyArray<{ type: string; customType?: string; data?: unknown }>,
	recorder?: SessionPresetRecorder,
): string | undefined {
	let name: string | null | undefined;
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== SESSION_MODEL_PRESET_CUSTOM_TYPE) continue;
		const data = entry.data;
		name = isRecord(data) && typeof data.name === "string" ? data.name : null;
	}
	if (!name) return undefined;
	const lookup = getModelPreset(settings, name);
	if (lookup.kind !== "found") return undefined;
	writeSessionPreset(settings, name, lookup.preset, recorder);
	return name;
}

/**
 * Models a role assignment may resolve to: an explicit session scope (`--models`), else the `enabledModels`
 * allowlist with role aliases read through `roleLookup`, else every available model. A scope derived from
 * `enabledModels` is skipped because a role change can outdate it.
 */
export function roleModelCandidates(
	session: Pick<ModelPresetSession, "getAvailableModels" | "scopedModels" | "scopedModelsFromSettings">,
	roleLookup?: ModelRoleLookup,
): Model[] {
	if (!session.scopedModelsFromSettings && session.scopedModels.length > 0) {
		return scopeAllowList(session.scopedModels);
	}
	return session.getAvailableModels(roleLookup);
}

/** First authed model for a preset with no `default`, mirroring startup's automatic pick. */
function pickAutomaticDefault(session: ModelPresetSession, candidates: Model[]): Model | undefined {
	return pickDefaultAvailableModel(
		candidates.filter(candidate => session.modelRegistry.hasConfiguredAuth(candidate)),
		provider => session.modelRegistry.hasConcreteAuth(provider),
	);
}

/**
 * Resolve the default model and thinking selector of `preview`, the settings as the switch leaves
 * them. Without an explicit `:level` on the selector, their `defaultThinkingLevel` applies: the
 * preset's own when it sets one.
 */
function resolvePresetDefault(
	session: ModelPresetSession,
	candidates: Model[],
	settings: Settings,
	preview: Settings,
): { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined } | string {
	const options = { settings, roleLookup: preview };
	const fallbackLevel = parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(preview));
	const roleValue = preview.getModelRole("default");
	if (!roleValue) {
		const model = pickAutomaticDefault(session, candidates);
		return model
			? { model, thinkingLevel: automaticThinkingLevel(model, fallbackLevel) }
			: "no model with configured credentials is available";
	}
	const resolved = resolveModelRoleValue(roleValue, candidates, options);
	if (!resolved.model) return `default model \`${roleValue}\` is not available`;
	if (!session.modelRegistry.hasConfiguredAuth(resolved.model)) {
		return `no credentials for ${resolved.model.provider}/${resolved.model.id}`;
	}
	return {
		model: resolved.model,
		thinkingLevel: resolved.explicitThinkingLevel
			? resolved.thinkingLevel
			: automaticThinkingLevel(resolved.model, fallbackLevel),
	};
}

/** Where {@link applyModelPreset} writes: the config layers (default) or this session's runtime overrides only. */
export type ModelPresetScope = "global" | "session";

export interface ApplyModelPresetOptions {
	scope?: ModelPresetScope;
}

/** A session preset in force: its name and the runtime-override values it displaced, in write order. */
interface SessionPresetState {
	name: string;
	baseRoles: Record<string, string>;
	recorder?: SessionPresetRecorder;
	displaced: Array<{ setting: AnySetting; previous: unknown; softPin: boolean }>;
}

const sessionPresets = new WeakMap<Settings, SessionPresetState>();

/** Name of the preset applied to this session with `scope: "session"`, if one is still in force. */
export function getSessionModelPreset(settings: Settings): string | undefined {
	return sessionPresets.get(settings)?.name;
}

function restoreDisplaced(settings: Settings, state: SessionPresetState): void {
	for (const { setting, previous, softPin } of [...state.displaced].reverse()) {
		if (softPin) {
			setting.clearOverride(settings);
			setting.pinDefault(settings);
			continue;
		}
		if (previous === undefined) setting.clearOverride(settings);
		else setting.override(settings, previous);
	}
}

/**
 * Remove the session preset: every runtime override it wrote goes back to the value (or absence) it had
 * before, including overrides that existed beforehand (`--model`, extension writes). The live model is left
 * alone. A recorded apply is followed by a cleared marker in the session file.
 *
 * @returns the cleared preset's name, or undefined when no session preset was active.
 */
export function clearSessionModelPreset(settings: Settings, recorder?: SessionPresetRecorder): string | undefined {
	const state = sessionPresets.get(settings);
	if (!state) return undefined;
	sessionPresets.delete(settings);
	restoreDisplaced(settings, state);
	recordSessionModelPreset(recorder ?? state.recorder, null);
	return state.name;
}

/** Write the preset as runtime overrides, first dropping a previous session preset so the baseline stays the original. */
function writeSessionPreset(
	settings: Settings,
	name: string,
	preset: ModelPreset,
	recorder?: SessionPresetRecorder,
): void {
	clearSessionModelPreset(settings);
	const state: SessionPresetState = {
		name,
		recorder,
		baseRoles: Object.fromEntries(
			Object.entries(settings.getModelRoles()).filter(
				(entry): entry is [string, string] => typeof entry[1] === "string",
			),
		),
		displaced: [],
	};
	const write = (setting: AnySetting, value: unknown) => {
		state.displaced.push({
			setting,
			previous: settings.runtimeOverrideValue(setting),
			softPin: settings.isRuntimeSoftPin(setting),
		});
		setting.override(settings, value);
	};
	try {
		// A `null` entry hides a role a lower layer sets, matching a global switch that clears omitted roles.
		// `default` is exempt: a runtime record override replaces the whole map, so dropping or nulling it would
		// send the live switch to the automatic pick (first authed model). A preset without `default` carries
		// the configured one over explicitly.
		const roles: Record<string, string | null> = { ...preset.modelRoles };
		const base = settings.getModelRoles();
		for (const role of Object.keys(base)) {
			if (Object.hasOwn(roles, role)) continue;
			roles[role] = role === "default" ? base[role]! : null;
		}
		// Keep every configured alias required by the default before hiding omitted roles.
		const pending = [roles.default];
		const visited = new Set<string>();
		while (pending.length) {
			for (const selector of normalizeModelPatternList(pending.pop() ?? undefined)) {
				const role = resolveExplicitModelRole(selector, settings);
				if (!role || visited.has(role)) continue;
				visited.add(role);
				if (roles[role] == null && base[role]) roles[role] = base[role]!;
				pending.push(roles[role]);
			}
		}

		write(cfgModelRoles, roles);
		if (preset.defaultThinkingLevel !== undefined) write(cfgDefaultThinkingLevel, preset.defaultThinkingLevel);
		for (const [id, value] of Object.entries(preset.settings ?? {})) {
			const setting = lookupSetting(id);
			if (setting) write(setting, value);
		}
	} catch (error) {
		restoreDisplaced(settings, state);
		throw error;
	}
	sessionPresets.set(settings, state);
}

function shadowedRoles(settings: Settings, preset: ModelPreset): ModelPresetShadowedRole[] {
	const effective = settings.getModelRoles();
	const roles = new Set([...Object.keys(effective), ...Object.keys(preset.modelRoles)]);
	const shadowed: ModelPresetShadowedRole[] = [];
	for (const role of [...roles].sort((a, b) => a.localeCompare(b))) {
		const expected = Object.hasOwn(preset.modelRoles, role) ? (preset.modelRoles[role] ?? undefined) : undefined;
		const actual = Object.hasOwn(effective, role) ? (effective[role] ?? undefined) : undefined;
		if (expected !== actual) {
			shadowed.push({ role, expected, actual, source: settings.getModelRoleProvenance(role) });
		}
	}
	return shadowed;
}

function shadowedThinking(settings: Settings, preset: ModelPreset): ModelPresetShadowedThinking | undefined {
	const expected = preset.defaultThinkingLevel;
	if (expected === undefined) return undefined;
	const actual = cfgDefaultThinkingLevel.get(settings);
	if (actual === expected) return undefined;
	return { expected, actual, source: cfgDefaultThinkingLevel.provenance(settings) };
}

/**
 * Switch the session to preset `name`: record it as the session's preset (dropping
 * `--model`/`--smol` role overrides and the session's own edits), make it the preset
 * new sessions start on, then switch the live model and thinking level to its default.
 * With `name` undefined (`/modelpreset clear`), the session leaves its preset for config
 * `modelRoles` alone and new sessions start on none.
 *
 * With `scope: "session"`, writes the preset's roles, `defaultThinkingLevel` and `settings`
 * as runtime overrides that are never persisted, then switches the live session.
 *
 * The default is checked against the scope the switched roles yield before anything
 * changes. A live switch that still fails afterwards is reported as `failed`, never as
 * a completed switch.
 */
export async function applyModelPreset(
	settings: Settings,
	session: ModelPresetSession,
	name: string | undefined,
	options: ApplyModelPresetOptions = {},
): Promise<ModelPresetSwitchResult> {
	const release = await acquireModelRoleMutation();
	try {
		return await applyModelPresetLocked(settings, session, name, options.scope ?? "global");
	} finally {
		release();
	}
}

async function applyModelPresetLocked(
	settings: Settings,
	session: ModelPresetSession,
	name: string | undefined,
	scope: ModelPresetScope,
): Promise<ModelPresetSwitchResult> {
	if (scope === "session") {
		if (name === undefined) {
			return { kind: "missing" };
		}
		const lookup = getModelPreset(settings, name);
		if (lookup.kind !== "found") return lookup;
		const { preset } = lookup;
		// Resolve against a detached overlay holding the roles, thinking level and settings the write will produce.
		const preview = settings.overlay({});
		const previous = sessionPresets.get(settings);
		if (previous) {
			restoreDisplaced(preview, previous);
			cfgModelRoles.override(preview, previous.baseRoles);
		}
		writeSessionPreset(preview, name, preset);
		const candidates = roleModelCandidates(session, preview);
		const live = resolvePresetDefault(session, candidates, preview, preview);
		if (typeof live === "string") {
			const presetDefault = Object.hasOwn(preset.modelRoles, "default") ? preset.modelRoles.default : undefined;
			const effectiveDefault = preview.getModelRole("default");
			const reason =
				effectiveDefault !== undefined && effectiveDefault !== presetDefault
					? `${live} (default set by ${SOURCE_LABELS[preview.getModelRoleProvenance("default")]})`
					: live;
			return { kind: "unavailable", reason };
		}
		writeSessionPreset(settings, name, preset, session.sessionManager);
		recordSessionModelPreset(session.sessionManager, name);
		if (session.scopedModelsFromSettings) await session.refreshScopedModels();
		const shadowed = shadowedRoles(settings, preset).filter(entry => Object.hasOwn(preset.modelRoles, entry.role));
		const thinkingShadow = shadowedThinking(settings, preset);
		try {
			await session.setModel(live.model, "default", { persist: false });
		} catch (error) {
			return { kind: "failed", reason: errorMessage(error) };
		}
		if (live.thinkingLevel !== undefined && live.thinkingLevel !== ThinkingLevel.Inherit) {
			session.setThinkingLevel(live.thinkingLevel);
		}
		return {
			kind: "switched",
			model: live.model,
			thinkingLevel: live.thinkingLevel,
			shadowed,
			shadowedThinking: thinkingShadow,
			skippedSettings: [],
		};
	}

	let preset: ModelPreset | undefined;
	if (name !== undefined) {
		const lookup = getModelPreset(settings, name);
		if (lookup.kind !== "found") return lookup;
		preset = lookup.preset;
	}
	// Role aliases and the default resolve against the roles the switch leaves, not the current ones.
	const target = name === undefined ? undefined : { preset: name };
	const preview = settings.previewSessionModelPreset(target);
	const candidates = roleModelCandidates(session, preview);
	const live = resolvePresetDefault(session, candidates, settings, preview);
	if (typeof live === "string") return { kind: "unavailable", reason: live };

	cfgModelRoles.clearOverride(settings);
	session.setModelPreset(target);
	if (name === undefined) cfgModelPreset.unset(settings);
	else cfgModelPreset.set(settings, name);
	if (session.scopedModelsFromSettings) await session.refreshScopedModels();
	try {
		await session.setModel(live.model, "default", { persist: false });
	} catch (error) {
		return { kind: "failed", reason: errorMessage(error) };
	}
	// setModel re-applies the model's default or keeps the current level; the preset decides instead.
	// `:inherit` means "no explicit level": leave what setModel applied rather than clearing the session level.
	if (live.thinkingLevel !== undefined && live.thinkingLevel !== ThinkingLevel.Inherit) {
		session.setThinkingLevel(live.thinkingLevel);
	}
	return {
		kind: "switched",
		model: live.model,
		thinkingLevel: live.thinkingLevel,
		shadowed: [],
		shadowedThinking: undefined,
		skippedSettings: Object.keys(preset?.settings ?? {}),
	};
}

/** The session-preset actions the extension host exposes, bound to one live session. */
export function createSessionModelPresetActions(session: Pick<AgentSession, "settings"> & ModelPresetSession) {
	return {
		applySessionModelPreset: (name: string) =>
			applyModelPreset(session.settings, session, name, { scope: "session" }),
		clearSessionModelPreset: () => clearSessionModelPreset(session.settings, session.sessionManager),
		getSessionModelPreset: () => getSessionModelPreset(session.settings),
	};
}

function describeRoleValue(value: string | undefined): string {
	return value ?? "(unset)";
}

/** One line per role (and the thinking level) the preset could not set, for status output. */
export function describeShadowedRoles(
	shadowed: readonly ModelPresetShadowedRole[],
	thinking?: ModelPresetShadowedThinking,
): string[] {
	const lines = shadowed.map(
		entry =>
			`${entry.role}: ${describeRoleValue(entry.actual)} from ${SOURCE_LABELS[entry.source]} (preset: ${describeRoleValue(entry.expected)})`,
	);
	if (thinking) {
		lines.push(
			`defaultThinkingLevel: ${describeRoleValue(thinking.actual)} from ${SOURCE_LABELS[thinking.source]} (preset: ${thinking.expected})`,
		);
	}
	return lines;
}

/** True when the switch applied the whole preset: switched, with no role or thinking level still decided elsewhere. */
export function isCleanModelPresetSwitch(result: ModelPresetSwitchResult): boolean {
	return result.kind === "switched" && result.shadowed.length === 0 && result.shadowedThinking === undefined;
}

/**
 * Warning for a session holding edits to its preset that were never saved back, for hosts to
 * show when they resume, fork or rewind it; undefined when the session holds none.
 */
export function unsavedModelPresetWarning(settings: Settings): string | undefined {
	const current = settings.sessionModelPreset;
	if (!current || !hasSessionModelPresetEdits(current)) return undefined;
	// The name comes from a session file, which may hold any config key or be written elsewhere.
	const preset = sanitizeText(current.preset);
	return `Session is on unsaved edits to model preset "${preset}": /modelpreset save ${preset} keeps them, /modelpreset switch ${preset} drops them`;
}

/** Short summary of a switch outcome (`name` undefined: `/modelpreset clear`) for status lines and command output. */
export function formatModelPresetSwitch(
	name: string | undefined,
	result: ModelPresetSwitchResult,
	scope: ModelPresetScope = "global",
): string {
	if (name === undefined) {
		switch (result.kind) {
			case "unavailable":
				return `Model preset not cleared: ${result.reason}`;
			case "failed":
				return `Session left its model preset, but the model was not switched: ${result.reason}`;
			case "switched": {
				const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
				return `Left model preset; on config roles (${result.model.provider}/${result.model.id}${thinking})`;
			}
			default:
				return `Model preset not cleared`;
		}
	}
	const forSession = scope === "session" ? " for this session" : "";
	switch (result.kind) {
		case "missing":
			return `Preset not found: ${name}`;
		case "invalid":
			return `Preset "${name}" is malformed: ${result.reason}`;
		case "unavailable":
			return `Preset "${name}" not applied: ${result.reason}`;
		case "failed":
			return scope === "session"
				? `Preset "${name}" roles applied, but the model was not switched: ${result.reason}`
				: `Session is on preset "${name}", but the model was not switched: ${result.reason}`;
		case "switched": {
			const thinking = result.thinkingLevel ? ` · ${result.thinkingLevel}` : "";
			const model = `${result.model.provider}/${result.model.id}${thinking}`;
			const elsewhere = describeShadowedRoles(result.shadowed, result.shadowedThinking);
			const skipped =
				result.skippedSettings.length > 0
					? `; settings not applied (session scope only): ${result.skippedSettings.join(", ")}`
					: "";
			if (elsewhere.length === 0) return `Switched to preset "${name}"${forSession} (${model})${skipped}`;
			return `Switched to preset "${name}"${forSession} (${model}); still set elsewhere: ${elsewhere.join("; ")}${skipped}`;
		}
	}
}
