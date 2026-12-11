/**
 * pi-thinking-auto-level — per-request thinking-level routing for Pi.
 *
 * Registers the virtual model `auto/effort`. Every request made with it is routed to the physical
 * model that answered last (or the first available reasoning model) with a thinking level chosen
 * for that request:
 *
 * - `user` — a local classifier rates the prompt: minimal / low / medium / high
 * - `continuation` — read-only tool results step down one level, mutating or failed ones hold
 * - `retry` — the level of the failed attempt
 * - `direct` — `directLevel` from the config (compaction, extension calls)
 *
 * The model never changes, only the thinking level, so the prompt cache survives.
 *
 * Picking a physical model in `/model` is read as "route to that model": the extension remembers
 * it as the target and returns the session to the virtual model, so per-request levels keep
 * working. Set `followModelSwitch: false` to keep the model picker authoritative instead.
 *
 * Usage: pi -e . --model auto/effort
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { classify, HttpBackend, type Backend } from "./classifier.ts";
import { agentDir, loadConfig, type Config, type LoadConfigResult } from "./config.ts";
import { routeRequest, type RouteDecision, type RouterState } from "./decide.ts";
import { EmbeddedBackend } from "./embedded.ts";
import { clampLevel, isLevel, snapToSupported, type Level } from "./router.ts";

const PROVIDER = "auto";
const MODEL_ID = "effort";
const STATUS_KEY = "thinking-auto-level";
const SETTINGS_FILE = "settings.json";

/**
 * Make the extension work out of the box: if `settings.json` has no `defaultModel`, point new
 * sessions at the virtual model. An existing choice is never overwritten.
 *
 * Returns `"written"` when the default was just set, `"present"` when a default already exists,
 * and `"skipped"` when the file is unreadable/unparsable or `autoActivate` is off.
 *
 * Two pi processes can start at the same time. The write goes to a temp file in the same
 * directory and is renamed into place, so a reader never sees a half-written file; and the
 * settings are re-read just before the rename, so a `defaultModel` another process wrote in the
 * meantime wins instead of being clobbered.
 */
function ensureDefaultModel(enabled: boolean): "written" | "present" | "skipped" {
	if (!enabled) return "skipped";
	const path = join(agentDir(), SETTINGS_FILE);
	const read = (): Record<string, unknown> | undefined => {
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch {
			// No file yet: start from an empty object.
			return {};
		}
		try {
			const parsed = JSON.parse(text);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
			return parsed as Record<string, unknown>;
		} catch {
			// A broken settings file is pi's problem to report; never rewrite it here.
			return undefined;
		}
	};
	const hasDefault = (settings: Record<string, unknown>): boolean =>
		typeof settings.defaultModel === "string" && settings.defaultModel.trim() !== "";

	const settings = read();
	if (!settings) return "skipped";
	if (hasDefault(settings)) return "present";
	settings.defaultProvider = PROVIDER;
	settings.defaultModel = MODEL_ID;
	const temp = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify(settings));
		// Re-read: if another process set a default while we were writing, keep theirs.
		const current = read();
		if (current && hasDefault(current)) {
			try {
				unlinkSync(temp);
			} catch {
				// Best effort.
			}
			return "present";
		}
		renameSync(temp, path);
		return "written";
	} catch {
		try {
			unlinkSync(temp);
		} catch {
			// Best effort.
		}
		return "skipped";
	}
}

/**
 * Levels the router can dispatch, weakest first. Used to work out what a physical model supports.
 *
 * The virtual model itself advertises **no** levels (`thinkingLevels: ["off"]`), so pi's footer
 * shows one level — the one the router dispatched — instead of a meaningless "selected" level
 * next to it. The level pi reports as selected is therefore always `off`; `fallbackLevel` in the
 * config is what the router uses when the classifier gives no answer.
 */
const SELECTABLE_LEVELS: readonly Level[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Whether a catalog entry is a real model rather than a virtual one. */
function isPhysical(model: Model<Api>): boolean {
	return model.api !== "pi-virtual" && (model as { type?: string }).type !== "image" && (model as { type?: string }).type !== "classifier";
}

interface Runtime {
	config: Config;
	loaded: LoadConfigResult;
	backend?: Backend;
	backendKey?: string;
	/** Physical model the user picked in `/model`; overrides "the model that answered last". */
	pinned?: Model<Api>;
	last?: { decision: RouteDecision; reason: string; model: string; at: number };
	/** Last real failure (classifier error, route error). */
	lastError?: string;
	/** Last progress message from the model download. Kept apart so it cannot hide an error. */
	progress?: string;
}

export default function (pi: ExtensionAPI) {
	const runtime: Runtime = { config: loadConfig().config, loaded: loadConfig() };

	function reload(): void {
		runtime.loaded = loadConfig();
		runtime.config = runtime.loaded.config;
		runtime.backendKey = undefined;
		void runtime.backend?.dispose?.().catch(() => undefined);
		runtime.backend = undefined;
	}

	function backend(): Backend {
		const { classifier } = runtime.config;
		const key = JSON.stringify([classifier.mode, classifier.model, classifier.baseUrl, classifier.httpModel, classifier.gpuLayers]);
		if (runtime.backend && runtime.backendKey === key) return runtime.backend;
		void runtime.backend?.dispose?.().catch(() => undefined);
		runtime.backendKey = key;
		if (classifier.mode === "http") {
			runtime.backend = new HttpBackend({
				baseUrl: classifier.baseUrl ?? "http://127.0.0.1:11434/v1",
				model: classifier.httpModel ?? classifier.model,
				...(classifier.apiKey ? { apiKey: classifier.apiKey } : {}),
				...(classifier.params ? { params: classifier.params } : {}),
			});
		} else {
			const spec = classifier.models[classifier.model];
			if (!spec) throw new Error(`unknown classifier model "${classifier.model}"`);
			runtime.backend = new EmbeddedBackend({
				modelsDir: agentDir(),
				spec,
				...(classifier.gpuLayers !== undefined ? { gpuLayers: classifier.gpuLayers } : {}),
				onProgress: (message) => {
					runtime.progress = message;
				},
			});
		}
		return runtime.backend;
	}

	/** Physical model to route to: the pinned choice, else the one that answered last. */
	function pickModel(request: ModelRouteRequest<RouterState>, ctx: ExtensionContext): Model<Api> | undefined {
		const pinned = runtime.pinned;
		if (pinned) {
			// A pinned model can disappear from the registry (provider removed, auth revoked).
			if (ctx.modelRegistry.find(pinned.provider, pinned.id)) return pinned;
			runtime.pinned = undefined;
		}
		const previous = request.previous?.model ?? request.failed?.model;
		if (previous && isPhysical(previous)) return previous;
		// `getAvailable()` is the auth-checked list; `getAll()` is the fallback when it is empty.
		const candidates = [...ctx.modelRegistry.getAvailable(), ...ctx.modelRegistry.getAll()].filter(isPhysical);
		return candidates.find((model) => model.reasoning) ?? candidates[0];
	}

	function supportedLevels(model: Model<Api>): Level[] {
		if (!model.reasoning) return ["off"];
		const map = (model as { thinkingLevelMap?: Record<string, string | null | undefined> }).thinkingLevelMap;
		const levels = SELECTABLE_LEVELS.filter((level) => {
			const mapped = map?.[level];
			if (mapped === null) return false;
			if (level === "xhigh" || level === "max") return mapped !== undefined;
			return true;
		});
		return levels.length > 0 ? levels : ["off"];
	}

	function toThinkingLevel(level: Level, model: Model<Api>): ModelThinkingLevel {
		return snapToSupported(level, supportedLevels(model)) as ModelThinkingLevel;
	}

	function showStatus(ctx: ExtensionContext, decision: RouteDecision, reason: string, model: Model<Api>): void {
		if (!runtime.config.showStatus) return;
		const classifier = decision.classification;
		const detail =
			decision.source === "classifier" && classifier?.level
				? `${classifier.level} ${classifier.ms} ms`
				: decision.source === "downshift" && decision.tools
					? `after ${decision.tools.map((tool) => tool.toolName).join(", ")}`
					: decision.source;
		try {
			ctx.ui.setStatus(STATUS_KEY, `think ${decision.level} (${detail}) → ${model.id}`);
		} catch {
			// Status output is best effort.
		}
		void reason;
	}

	pi.registerVirtualModel<RouterState>({
		provider: PROVIDER,
		id: MODEL_ID,
		name: "Auto (thinking level)",
		// No levels of its own: the router picks one per request, and pi's footer then shows only
		// the level that was actually dispatched (see SELECTABLE_LEVELS).
		thinkingLevels: ["off"],
		async route(request, ctx): Promise<ModelRoute<RouterState>> {
			const model = pickModel(request, ctx);
			// Always `off` in practice (the virtual model has no levels); `fallbackLevel` is the real
			// fallback, and `selectedLevel` only matters for callers that do not pass one.
			const selected = isLevel(request.thinkingLevel) ? request.thinkingLevel : "medium";
			if (!model) {
				// Nothing to route to: let pi report the missing model with the selected level.
				throw new Error("pi-thinking-auto-level: no physical model available to route to");
			}
			try {
				const decision = await routeRequest(
					{
						reason: request.reason,
						selectedLevel: selected,
						...(request.previous?.thinkingLevel && isLevel(request.previous.thinkingLevel)
							? { previousLevel: request.previous.thinkingLevel }
							: {}),
						...(request.failed?.thinkingLevel && isLevel(request.failed.thinkingLevel)
							? { failedLevel: request.failed.thinkingLevel }
							: {}),
						...(request.state ? { state: request.state } : {}),
						messages: request.messages,
					},
					{
						settings: runtime.config,
						fallbackLevel: runtime.config.fallbackLevel,
						// The target can think or it cannot: when it cannot, skip the classifier
						// entirely and dispatch `off` at no classification cost.
						thinkingSupported: model.reasoning,
						classify: async (prompt, signal) => {
							const b = backend();
							// A cold model load is not a classifier hang: wait for it before starting the
							// timeout, or the first prompt of a process would always fall back.
							await b.warm?.().catch(() => undefined);
							const result = await classify(b, prompt, {
								timeoutMs: runtime.config.classifier.timeoutMs,
								...(signal ? { signal } : {}),
							});
							if (result.error) runtime.lastError = result.error;
							return result;
						},
						...(request.signal ? { signal: request.signal } : {}),
					},
				);
				runtime.last = { decision, reason: request.reason, model: `${model.provider}/${model.id}`, at: Date.now() };
				showStatus(ctx, decision, request.reason, model);
				return {
					model,
					thinkingLevel: toThinkingLevel(decision.level, model),
					state: decision.state,
				};
			} catch (error) {
				// `route()` must never throw: fall back to the selected level on the same model.
				runtime.lastError = error instanceof Error ? error.message : String(error);
				const level = clampLevel(selected, runtime.config.minLevel, runtime.config.maxLevel, "medium");
				return { model, thinkingLevel: toThinkingLevel(level, model) };
			}
		},
	});

	pi.registerCommand("thinking-auto-level", {
		description: "Show or reload pi-thinking-auto-level status",
		getArgumentCompletions: (prefix) =>
			["status", "reload", "probe"]
				.filter((value) => value.startsWith(prefix.trim()))
				.map((value) => ({ value, label: value })),
		async handler(args, ctx) {
			const command = args.trim().split(/\s+/)[0] ?? "status";
			if (command === "reload") {
				reload();
				ctx.ui.notify(`pi-thinking-auto-level: reloaded ${runtime.loaded.path}`, "info");
				return;
			}
			if (command === "probe") {
				const { classifier } = runtime.config;
				ctx.ui.notify("pi-thinking-auto-level: probing classifier…", "info");
				const result = await classify(backend(), "Rename the variable `a` to `count` in src/index.ts.", {
					timeoutMs: Math.max(classifier.timeoutMs, 30_000),
				});
				const lines = [
					`backend: ${runtime.backend?.name ?? "?"}`,
					result.level
					? `answer: ${result.level} (${result.ms} ms)${result.request && result.request !== "none" ? `, request: ${result.request}` : ""}`
					: `failed: ${result.error ?? "no answer"} (${result.ms} ms)`,
				];
				ctx.ui.notify(lines.join("\n"), result.level ? "info" : "error");
				return;
			}
			const { config, loaded } = runtime;
			const last = runtime.last;
			const lines = [
				`config: ${loaded.path}${loaded.exists ? "" : " (missing, using defaults)"}${loaded.error ? ` — ${loaded.error}` : ""}`,
				`levels: ${config.minLevel} … ${config.maxLevel}, direct ${config.directLevel}, downshift ${config.downshiftContinuations ? "on" : "off"}`,
				`classifier: ${config.classifier.mode} ${config.classifier.model} (timeout ${config.classifier.timeoutMs} ms)`,
				last
					? `last: ${last.reason} → ${last.decision.level} [${last.decision.source}] on ${last.model}` +
						(last.decision.classification?.level
							? ` (classifier ${last.decision.classification.level}, ${last.decision.classification.ms} ms)`
							: "")
					: "last: no request routed yet",
				runtime.lastError ? `last error: ${runtime.lastError}` : "",
				runtime.progress ? `progress: ${runtime.progress}` : "",
			].filter(Boolean);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		const active = ctx.model?.provider === PROVIDER && ctx.model?.id === MODEL_ID;
		const activation = ensureDefaultModel(runtime.config.autoActivate);
		// Load the classifier while the user types. A cold load takes seconds and would otherwise
		// exceed `timeoutMs` on the first prompt, silently falling back to `fallbackLevel`.
		if (active) void backend().warm?.().catch(() => undefined);
		if (activation === "written") {
			ctx.ui.notify(
				`pi-thinking-auto-level: default model set to ${PROVIDER}/${MODEL_ID}. ` +
					(active ? "Active." : "Restart pi or pick \"Auto (thinking level)\" to activate now."),
				"info",
			);
			return;
		}
		if (active || !runtime.config.autoActivate) return;
		ctx.ui.notify(
			`pi-thinking-auto-level: inactive — select "Auto (thinking level)" to enable per-request thinking levels.`,
			"info",
		);
	});

	pi.on("session_shutdown", async () => {
		await runtime.backend?.dispose?.().catch(() => undefined);
		runtime.backend = undefined;
		runtime.backendKey = undefined;
	});

	/**
	 * A physical model picked in `/model` is a routing target, not a way out of the extension.
	 * Without this, the session silently leaves the virtual model and per-request levels stop —
	 * no error, no notice, just a footer that stops changing.
	 */
	pi.on("model_select", async (event, ctx) => {
		if (!runtime.config.followModelSwitch) return;
		const chosen = event.model;
		if (chosen.provider === PROVIDER && chosen.id === MODEL_ID) return;
		if (!isPhysical(chosen)) return;
		runtime.pinned = chosen;
		const virtual = ctx.modelRegistry.find(PROVIDER, MODEL_ID);
		if (!virtual) {
			ctx.ui.notify(
				`pi-thinking-auto-level: routing to ${chosen.provider}/${chosen.id}, but ${PROVIDER}/${MODEL_ID} is not registered — per-request levels are off.`,
				"warning",
			);
			return;
		}
		if (!(await pi.setModel(virtual))) {
			ctx.ui.notify(
				`pi-thinking-auto-level: cannot return to ${PROVIDER}/${MODEL_ID} — per-request levels are off.`,
				"warning",
			);
			return;
		}
		ctx.ui.notify(
			chosen.reasoning
				? `pi-thinking-auto-level: routing to ${chosen.provider}/${chosen.id} with per-request levels.`
				: `pi-thinking-auto-level: routing to ${chosen.provider}/${chosen.id}; it has no thinking levels, so every request dispatches at off and the classifier stays idle.`,
			"info",
		);
	});
}
