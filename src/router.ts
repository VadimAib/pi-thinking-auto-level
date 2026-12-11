/**
 * Router rules: level ordering, clamping, snapping to what a model supports, and the downshift
 * rules for continuation requests. No regex scoring lives here — the difficulty decision comes
 * from the classifier (see `classifier.ts`), this module only turns it into a level.
 */

/** Every thinking level Pi knows, weakest first. */
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type Level = (typeof LEVELS)[number];

/**
 * Levels the classifier can answer with. `off` and `max` are never classifier answers; `xhigh`
 * is reserved for explicit user requests to think harder, never a plain difficulty rating.
 */
export type Difficulty = "minimal" | "low" | "medium" | "high" | "xhigh";

export const DIFFICULTIES: readonly Difficulty[] = ["minimal", "low", "medium", "high", "xhigh"];

/** The kind of thinking-effort request a user makes explicitly, as detected by the classifier. */
export type EffortRequest = "more" | "less" | "none";

/**
 * Map a difficulty rating plus a detected effort request to the level for this request.
 * `more` lifts the level into the high … xhigh band (xhigh when the task itself rates
 * high); `less` lowers it into the low … medium band (medium when the task is at least
 * medium), and an explicit "don't think" on a trivial task turns thinking fully off.
 * The mapping is deterministic; the model only detects the request and rates the
 * difficulty.
 */
export function resolveEffortLevel(difficulty: Difficulty, request: EffortRequest = "none"): Level {
	switch (request) {
		case "more":
			return difficulty === "high" || difficulty === "xhigh" ? "xhigh" : "high";
		case "less":
			// An explicit "don't think" on a trivial task turns thinking fully off;
			// otherwise the floor stays at `low` so a reasoning model keeps a sliver.
			if (difficulty === "minimal") return "off";
			return difficulty === "high" || difficulty === "xhigh" || difficulty === "medium" ? "medium" : "low";
		default:
			return difficulty;
	}
}

/** Tools that only read state. A successful call means the turn is still gathering context. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"ls",
	"grep",
	"find",
	"glob",
	"web_search",
	"web_fetch",
]);

/** Tools that change state. A successful call means real work is happening. */
export const MUTATING_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "bash", "patch"]);

export function isLevel(value: unknown): value is Level {
	return typeof value === "string" && (LEVELS as readonly string[]).includes(value);
}

export function levelIndex(level: Level): number {
	return LEVELS.indexOf(level);
}

/** Move `level` by `steps` positions, never leaving `[min, max]`. */
export function stepLevel(level: Level, steps: number, min: Level, max: Level): Level {
	const low = levelIndex(min);
	const high = levelIndex(max);
	const target = Math.min(Math.max(levelIndex(level) + steps, low), high);
	return LEVELS[target] ?? min;
}

/**
 * Clamp a level into `[min, max]`. An unknown level falls back to `fallback`, which is then
 * clamped as well.
 */
export function clampLevel(level: unknown, min: Level, max: Level, fallback: Level): Level {
	const base = isLevel(level) ? level : fallback;
	const low = levelIndex(min);
	const high = levelIndex(max);
	const index = Math.min(Math.max(levelIndex(base), low), high);
	return LEVELS[index] ?? fallback;
}

/**
 * Snap a level to the closest level the model actually supports. Ties prefer the lower level, so
 * a model without `high` gets `medium` rather than `xhigh`.
 */
export function snapToSupported(level: Level, supported: readonly Level[]): Level {
	if (supported.length === 0) return level;
	if (supported.includes(level)) return level;
	const wanted = levelIndex(level);
	let best = supported[0] as Level;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const candidate of supported) {
		const distance = Math.abs(levelIndex(candidate) - wanted);
		if (distance < bestDistance || (distance === bestDistance && levelIndex(candidate) < levelIndex(best))) {
			best = candidate;
			bestDistance = distance;
		}
	}
	return best;
}

/** A tool result the router looks at. Mirrors the fields of pi's `ToolResultMessage`. */
export interface ToolOutcome {
	toolName: string;
	isError: boolean;
}

export type ContinuationKind = "read-only" | "mutating" | "failed" | "unknown";

/** Classify the tool results that arrived since the last assistant request. */
export function continuationKind(results: readonly ToolOutcome[]): ContinuationKind {
	if (results.length === 0) return "unknown";
	if (results.some((result) => result.isError)) return "failed";
	if (results.some((result) => MUTATING_TOOLS.has(result.toolName))) return "mutating";
	if (results.every((result) => READ_ONLY_TOOLS.has(result.toolName))) return "read-only";
	return "unknown";
}

/**
 * Level for a continuation request.
 *
 * - read-only tools → one step down, but not below `min`
 * - mutating tools → keep the level
 * - a failed tool → keep the level
 * - anything else → keep the level
 */
export function continuationLevel(
	current: Level,
	results: readonly ToolOutcome[],
	min: Level,
	max: Level,
	downshift: boolean,
): Level {
	const kind = continuationKind(results);
	if (!downshift || kind !== "read-only") return clampLevel(current, min, max, current);
	return stepLevel(current, -1, min, max);
}

/** Tool results that arrived after the last user message. */
export function toolResultsSinceLastUser(
	messages: readonly { role: string; toolName?: string; isError?: boolean }[],
): ToolOutcome[] {
	let start = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") {
			start = i + 1;
			break;
		}
	}
	const results: ToolOutcome[] = [];
	for (let i = start; i < messages.length; i++) {
		const message = messages[i];
		if (message?.role !== "toolResult" || typeof message.toolName !== "string") continue;
		results.push({ toolName: message.toolName, isError: message.isError === true });
	}
	return results;
}

/** Text of the last user message, with image and other blocks dropped. */
export function lastUserText(messages: readonly { role: string; content?: unknown }[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "user") continue;
		const content = message.content;
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return "";
		return content
			.flatMap((block) => {
				if (typeof block === "string") return [block];
				if (block && typeof block === "object" && "type" in block && block.type === "text") {
					const text = (block as { text?: unknown }).text;
					return typeof text === "string" ? [text] : [];
				}
				return [];
			})
			.join("\n");
	}
	return "";
}
