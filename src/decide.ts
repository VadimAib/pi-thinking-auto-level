/**
 * The routing decision itself, independent of pi. `index.ts` adapts pi's virtual-model request to
 * `RouteInput` and turns the result back into a `ModelRoute`.
 *
 * The router never throws: every failure path returns a level, and the caller falls back to the
 * level the user selected.
 */

import type { ClassifyResult } from "./classifier.ts";
import {
	clampLevel,
	continuationLevel,
	lastUserText,
	toolResultsSinceLastUser,
	type Level,
	type ToolOutcome,
} from "./router.ts";

export type RouteReason = "user" | "continuation" | "retry" | "direct";

/** Router state stored on the session branch. */
export interface RouterState {
	/** Level chosen for the current turn. */
	turnLevel: Level;
	/** Level of the previous request, whatever the reason. */
	lastLevel: Level;
	/** Number of routed requests in this session branch. */
	requests: number;
}

export interface RouteInput {
	reason: RouteReason;
	/** Level the user selected on the virtual model. */
	selectedLevel: Level;
	/** Level of the latest successful response, if any. */
	previousLevel?: Level;
	/** Level of the failed request, for `retry`. */
	failedLevel?: Level;
	state?: RouterState;
	messages: readonly { role: string; content?: unknown; toolName?: string; isError?: boolean }[];
}

export interface RouteSettings {
	minLevel: Level;
	maxLevel: Level;
	directLevel: Level;
	downshiftContinuations: boolean;
}

export interface RouteDecision {
	level: Level;
	state: RouterState;
	/** Why this level was chosen, for `/thinking-auto-level`. */
	source: "classifier" | "downshift" | "held" | "retry" | "direct" | "fallback";
	/** Classifier answer and timing, when the classifier ran. */
	classification?: ClassifyResult;
	/** Tool results the decision looked at, for continuation requests. */
	tools?: ToolOutcome[];
}

/** Classify the prompt; `undefined` means the classifier is unavailable or gave no answer. */
export type Classifier = (prompt: string, signal?: AbortSignal) => Promise<ClassifyResult | undefined>;

export interface RouteOptions {
	settings: RouteSettings;
	classify: Classifier;
	signal?: AbortSignal;
}

function initialState(level: Level): RouterState {
	return { turnLevel: level, lastLevel: level, requests: 0 };
}

function nextState(state: RouterState, level: Level): RouterState {
	return { turnLevel: level, lastLevel: level, requests: state.requests + 1 };
}

/** Decide the thinking level for one request. Never throws. */
export async function routeRequest(input: RouteInput, options: RouteOptions): Promise<RouteDecision> {
	const { settings } = options;
	const clamp = (level: Level) => clampLevel(level, settings.minLevel, settings.maxLevel, input.selectedLevel);
	const fallbackLevel = clamp(input.selectedLevel);
	const state = input.state ?? initialState(fallbackLevel);

	try {
		switch (input.reason) {
			case "direct": {
				// No state for direct requests: pi ignores it, and the turn state must survive.
				return { level: clamp(settings.directLevel), state, source: "direct" };
			}
			case "retry": {
				const level = clamp(input.failedLevel ?? input.previousLevel ?? state.lastLevel);
				return { level, state: nextState(state, level), source: "retry" };
			}
			case "continuation": {
				const tools = toolResultsSinceLastUser(input.messages);
				const base = clamp(input.previousLevel ?? state.turnLevel);
				const level = continuationLevel(base, tools, settings.minLevel, settings.maxLevel, settings.downshiftContinuations);
				const source = level === base ? "held" : "downshift";
				return { level, state: nextState(state, level), source, tools };
			}
			case "user": {
				const prompt = lastUserText(input.messages);
				const classification = await options.classify(prompt, options.signal).catch(() => undefined);
				if (classification?.level) {
					const level = clamp(classification.level);
					return { level, state: nextState(state, level), source: "classifier", classification };
				}
				// Classifier unavailable: keep the level the user selected.
				return { level: fallbackLevel, state: nextState(state, fallbackLevel), source: "fallback", classification };
			}
		}
	} catch {
		// Unreachable in practice; kept so `route()` can never throw.
	}
	return { level: fallbackLevel, state: nextState(state, fallbackLevel), source: "fallback" };
}
