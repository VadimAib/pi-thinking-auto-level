/**
 * Config file: `$PI_CODING_AGENT_DIR/pi-thinking-auto-level.json`, default
 * `~/.pi/agent/pi-thinking-auto-level.json`. Missing or broken files fall back to defaults; a
 * broken file never stops pi from starting.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODELS, type ModelSpec } from "./embedded.ts";
import { clampLevel, isLevel, levelIndex, type Level } from "./router.ts";

export const CONFIG_FILE_NAME = "pi-thinking-auto-level.json";

export interface ClassifierConfig {
	/** `embedded` runs node-llama-cpp in-process, `http` talks to an OpenAI-compatible endpoint. */
	mode: "embedded" | "http";
	/** Key into `models`. */
	model: string;
	models: Record<string, ModelSpec>;
	/** HTTP mode: base URL of the OpenAI-compatible server, e.g. `http://127.0.0.1:11434/v1`. */
	baseUrl?: string;
	/** HTTP mode: model name the server knows. Defaults to `model`. */
	httpModel?: string;
	/** HTTP mode: bearer token. */
	apiKey?: string;
	/** HTTP mode: extra request body fields. */
	params?: Record<string, unknown>;
	/** Give up after this long and fall back. */
	timeoutMs: number;
	/** Layers offloaded to the GPU in embedded mode. */
	gpuLayers?: number | "auto" | "max";
}

export interface Config {
	classifier: ClassifierConfig;
	/** Lower bound for routing; `off` (the default) means unbounded. */
	minLevel: Level;
	/** Upper bound for routing; `max` (the default) means unbounded. */
	maxLevel: Level;
	/** Level for requests outside the agent loop: compaction, extension calls. */
	directLevel: Level;
	/**
	 * Level used when the classifier is unavailable (model missing, timeout, unparsable answer).
	 * The virtual model advertises no thinking levels of its own, so this is the only fallback.
	 */
	fallbackLevel: Level;
	/** Step down after read-only tool results. */
	downshiftContinuations: boolean;
	/** Show the last routing decision in the footer. */
	showStatus: boolean;
	/**
	 * Point new sessions at the virtual model when `settings.json` has no `defaultModel`.
	 * An existing default is never overwritten. Set to `false` to keep model selection manual.
	 */
	autoActivate: boolean;
	/**
	 * When a physical model is picked, treat it as the routing target and return the session to
	 * the virtual model. Without this, picking a physical model silently leaves the extension out
	 * of the request path. Set to `false` to keep the model picker authoritative.
	 */
	followModelSwitch: boolean;
}

export const DEFAULT_CONFIG: Config = {
	classifier: {
		mode: "embedded",
		model: "gemma3-1b",
		models: DEFAULT_MODELS,
		timeoutMs: 2500,
	},
	// No bounds by default: the router moves freely over the whole `off … max` scale. Set
	// `minLevel` / `maxLevel` in the config file to clamp every decision into a narrower range.
	minLevel: "off",
	maxLevel: "max",
	directLevel: "low",
	fallbackLevel: "medium",
	downshiftContinuations: true,
	showStatus: true,
	autoActivate: true,
	followModelSwitch: true,
};

/** The agent directory pi uses: `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function agentDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_CODING_AGENT_DIR?.trim();
	if (override) return override;
	return join(homedir(), ".pi", "agent");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(agentDir(env), CONFIG_FILE_NAME);
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asLevel(value: unknown, fallback: Level): Level {
	return isLevel(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function parseModels(value: unknown): Record<string, ModelSpec> {
	const models: Record<string, ModelSpec> = { ...DEFAULT_MODELS };
	for (const [key, raw] of Object.entries(asRecord(value))) {
		const entry = asRecord(raw);
		const repo = typeof entry.repo === "string" ? entry.repo : undefined;
		const file = typeof entry.file === "string" ? entry.file : undefined;
		if (!repo || !file) continue;
		const family = entry.family;
		models[key] = {
			repo,
			file,
			family:
				family === "gemma3" || family === "qwen3" || family === "phi4" || family === "chatml"
					? family
					: "chatml",
			...(typeof entry.sizeMb === "number" ? { sizeMb: entry.sizeMb } : {}),
		};
	}
	return models;
}

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Expand `$VAR` and `${VAR}` references from the environment. Unknown variables are left
 * untouched so the caller can report them instead of silently sending a literal `$VAR`.
 */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
	return value.replace(ENV_REF, (match, braced: string | undefined, bare: string | undefined) => {
		const name = braced ?? bare ?? "";
		const resolved = env[name];
		return resolved === undefined ? match : resolved;
	});
}

/** Names of `$VAR` references the environment does not define. */
export function missingEnvRefs(value: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const missing: string[] = [];
	for (const match of value.matchAll(ENV_REF)) {
		const name = match[1] ?? match[2];
		if (name && env[name] === undefined) missing.push(name);
	}
	return missing;
}

/** Merge a parsed JSON object over the defaults. Unknown fields are ignored, bad values replaced. */
export function normalizeConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
	const root = asRecord(raw);
	const classifierRaw = asRecord(root.classifier);
	const models = parseModels(classifierRaw.models);
	const mode = classifierRaw.mode === "http" ? "http" : "embedded";
	const model = typeof classifierRaw.model === "string" && classifierRaw.model in models ? classifierRaw.model : DEFAULT_CONFIG.classifier.model;
	const minLevel = asLevel(root.minLevel, DEFAULT_CONFIG.minLevel);
	const maxLevel = asLevel(root.maxLevel, DEFAULT_CONFIG.maxLevel);
	const [low, high] = levelIndex(minLevel) <= levelIndex(maxLevel) ? [minLevel, maxLevel] : [maxLevel, minLevel];
	return {
		classifier: {
			mode,
			model,
			models,
			timeoutMs: asNumber(classifierRaw.timeoutMs, DEFAULT_CONFIG.classifier.timeoutMs),
			...(typeof classifierRaw.baseUrl === "string" ? { baseUrl: expandEnv(classifierRaw.baseUrl, env) } : {}),
			...(typeof classifierRaw.httpModel === "string" ? { httpModel: classifierRaw.httpModel } : {}),
			...(typeof classifierRaw.apiKey === "string" ? { apiKey: expandEnv(classifierRaw.apiKey, env) } : {}),
			...(classifierRaw.params && typeof classifierRaw.params === "object"
				? { params: classifierRaw.params as Record<string, unknown> }
				: {}),
			...(classifierRaw.gpuLayers === "auto" || classifierRaw.gpuLayers === "max" || typeof classifierRaw.gpuLayers === "number"
				? { gpuLayers: classifierRaw.gpuLayers as number | "auto" | "max" }
				: {}),
		},
		minLevel: low,
		maxLevel: high,
		directLevel: clampLevel(root.directLevel, low, high, DEFAULT_CONFIG.directLevel),
		fallbackLevel: clampLevel(root.fallbackLevel, low, high, DEFAULT_CONFIG.fallbackLevel),
		downshiftContinuations: asBoolean(root.downshiftContinuations, DEFAULT_CONFIG.downshiftContinuations),
		showStatus: asBoolean(root.showStatus, DEFAULT_CONFIG.showStatus),
		autoActivate: asBoolean(root.autoActivate, DEFAULT_CONFIG.autoActivate),
		followModelSwitch: asBoolean(root.followModelSwitch, DEFAULT_CONFIG.followModelSwitch),
	};
}

export interface LoadConfigResult {
	config: Config;
	path: string;
	/** Set when the file exists but could not be read or parsed. */
	error?: string;
	/** Whether the file exists. */
	exists: boolean;
}

/** Read the config file. Never throws. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadConfigResult {
	const path = configPath(env);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { config: normalizeConfig({}, env), path, exists: false };
		return { config: normalizeConfig({}, env), path, exists: true, error: `cannot read ${path}: ${String(error)}` };
	}
	try {
		const config = normalizeConfig(JSON.parse(text), env);
		const missing = [
			...new Set([
				...missingEnvRefs(config.classifier.apiKey ?? "", env),
				...missingEnvRefs(config.classifier.baseUrl ?? "", env),
			]),
		];
		if (missing.length > 0) {
			return {
				config,
				path,
				exists: true,
				error: `unset environment variable(s): ${missing.join(", ")}`,
			};
		}
		return { config, path, exists: true };
	} catch (error) {
		return { config: normalizeConfig({}, env), path, exists: true, error: `invalid JSON in ${path}: ${String(error)}` };
	}
}

/** The config file contents a fresh install should get. */
export function exampleConfig(): string {
	return `${JSON.stringify(
		{
			classifier: {
				mode: "embedded",
				model: "gemma3-1b",
				timeoutMs: 2500,
				models: DEFAULT_MODELS,
			},
			minLevel: "off",
			maxLevel: "max",
			directLevel: "low",
			fallbackLevel: "medium",
			downshiftContinuations: true,
			showStatus: true,
			autoActivate: true,
			followModelSwitch: true,
		},
		null,
		"\t",
	)}\n`;
}
