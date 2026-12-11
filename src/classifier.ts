/**
 * Classifier backends and answer parsing. A backend turns a prompt into a raw string; everything
 * else (prompt, parsing, timeouts, fallback) is shared.
 */

import type { Difficulty, EffortRequest } from "./router.ts";

export const SYSTEM_PROMPT = `Classify the difficulty of this coding task. Answer with exactly one word: minimal, low, medium, high.

minimal = trivial, self-contained, needs almost no reasoning
low = rename, typo, one-line edit, simple factual question
medium = small self-contained feature, single-spot bugfix, explaining one piece of code
high = spans multiple files, real debugging, design decision, multi-part refactor`;

/**
 * The prompt the embedded backend sends. Gemma-3-1B ignores a system turn and starts answering the
 * task instead of classifying it, so the instructions go into the user turn, right before the
 * answer. Measured on 20 prompts: 65% exact, 100% within one level, ~200 ms median.
 */
export function buildPrompt(task: string): string {
	return `${SYSTEM_PROMPT}\n\nTask: ${task}\n\nAnswer:`;
}

/**
 * One-word yes/no detectors for explicit thinking-effort requests. 1B models follow a handful of
 * examples far better than abstract definitions; the examples are multilingual on purpose, and the
 * question itself tells the model to generalize ("in any language") — no phrase lists live in
 * code. `HARDER_PROMPT` is asked first; `LESS_PROMPT` only when it answered "no".
 */
export const HARDER_PROMPT = (task: string): string => `Does the user's own message contain an explicit instruction to think harder or more carefully? Answer "yes" only when the user's words say so, in any language. A task that merely sounds difficult is not a request.

Examples:
"Think really hard before you answer. Fix the typo in the title." → yes
"Think hard before answering: what is 2+2?" → yes
"Хорошо подумай над решением. Переименуй переменную a в b." → yes
"Fix the typo in the title." → no
"What is 2+2?" → no
"Refactor the auth module to support multiple providers and fix the token refresh race condition." → no
"Just answer quickly, no need to think it over. Refactor the auth module." → no

Message: ${task}

Answer with one word: yes or no.`;

export const LESS_PROMPT = (task: string): string => `Does the user's message explicitly say to think less, to answer quickly, or to keep it simple? Answer in one word: yes or no.

Examples:
"No need to think hard, just answer quickly. Refactor the auth module." → yes
"Без лишнего обдумывания, коротко. Напиши тест для парсера." → yes
"Please think really hard before answering. Fix the typo." → no
"Fix the typo in the title." → no

Message: ${task}

Answer:`;

/** How much of the user message the classifier sees. */
export const MAX_PROMPT_CHARS = 4000;

export interface Backend {
	/** Short name for status output, e.g. `embedded gemma3-1b`. */
	readonly name: string;
	/** Raw completion of the difficulty question for `task` (the task wrapped in SYSTEM_PROMPT). May throw; callers handle failures. */
	complete(task: string, signal?: AbortSignal): Promise<string>;
	/** Raw completion of an arbitrary question text, sent as-is as the user turn. Used for the effort-request detectors. */
	completeRaw(text: string, signal?: AbortSignal): Promise<string>;
	/** Release resources. */
	dispose?(): Promise<void>;
	/** Load the model ahead of the first request. Optional; `complete` loads on demand. */
	warm?(): Promise<void>;
}

export interface ClassifyOptions {
	timeoutMs: number;
	signal?: AbortSignal;
}

export interface ClassifyResult {
	level?: Difficulty;
	raw?: string;
	error?: string;
	ms: number;
	/** Detected explicit effort request; `none` when there is none or the detectors failed. */
	request?: EffortRequest;
}

/** Trim a user prompt to what the classifier needs. */
export function preparePrompt(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= MAX_PROMPT_CHARS) return trimmed;
	return `${trimmed.slice(0, MAX_PROMPT_CHARS)}\n…`;
}
/**
 * Parse a classifier answer. Strips ` thinking…</thinking>` blocks, then takes the first
 * difficulty word. `xhigh` never matches `high` because the word boundary check rejects it.
 * When the model drifts to a synonym outside the answer vocabulary (e.g. `trivial`), a small
 * closed alias set maps it back; the answer vocabulary stays English regardless of the
 * prompt’s language.
 */
const ANSWER_ALIASES: Record<string, Difficulty> = {
	trivial: "minimal",
	easy: "low",
	simple: "low",
	hard: "high",
	complex: "high",
};

export function parseAnswer(raw: string): Difficulty | undefined {
	const withoutThinking = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, " ");
	const match = /\b(minimal|low|medium|xhigh|high)\b/i.exec(withoutThinking);
	if (match?.[1]) return match[1].toLowerCase() as Difficulty;
	const alias = /\b(trivial|easy|simple|hard|complex)\b/i.exec(withoutThinking);
	return alias?.[1] ? ANSWER_ALIASES[alias[1].toLowerCase()] : undefined;
}

/** Parse a yes/no answer. Strips thinking blocks; needs exactly one of the two words. */
export function parseYesNo(raw: string): "yes" | "no" | undefined {
	const withoutThinking = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, " ").toLowerCase();
	const yes = /\byes\b/.test(withoutThinking);
	const no = /\bno\b/.test(withoutThinking);
	if (yes && !no) return "yes";
	if (no && !yes) return "no";
	return undefined;
}

/** Reject after `ms`, or when `signal` aborts. */
export function withTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
	if (signal?.aborted) return Promise.reject(new Error("aborted"));
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`classifier timed out after ${ms} ms`)), ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * Run the backend and parse its answers. Never throws.
 *
 * Three one-word questions, in cascade: difficulty (`SYSTEM_PROMPT`), then the `more` detector
 * (`HARDER_PROMPT`), then the `less` detector (`LESS_PROMPT`) only when the first answered
 * "no". The detectors refine the decision; a detector failure keeps the difficulty rating.
 */
export async function classify(
	backend: Backend,
	prompt: string,
	options: ClassifyOptions,
): Promise<ClassifyResult> {
	const started = Date.now();
	const prepared = preparePrompt(prompt);
	if (prepared.length === 0) return { ms: 0, error: "empty prompt" };
	let raw: string;
	try {
		raw = await withTimeout(backend.complete(prepared, options.signal), options.timeoutMs, options.signal);
	} catch (error) {
		return { ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
	}
	const level = parseAnswer(raw);
	const result: ClassifyResult = level
		? { level, raw, request: "none", ms: 0 }
		: { raw, request: "none", ms: 0, error: `unparsable answer: ${JSON.stringify(raw.slice(0, 80))}` };
	// Detect an explicit effort request, but only when the difficulty rating itself is usable.
	if (level) {
		try {
			const q1 = parseYesNo(await withTimeout(backend.completeRaw(HARDER_PROMPT(prepared), options.signal), options.timeoutMs, options.signal));
			if (q1 === "yes") {
				result.request = "more";
			} else {
				const q2 = parseYesNo(await withTimeout(backend.completeRaw(LESS_PROMPT(prepared), options.signal), options.timeoutMs, options.signal));
				if (q2 === "yes") result.request = "less";
			}
		} catch {
			// Detector timeout or abort: the difficulty rating still stands, with no request.
		}
	}
	result.ms = Date.now() - started;
	return result;
}

/** OpenAI-compatible `/chat/completions` backend: Ollama, LM Studio, llama.cpp server, cloud. */
export interface HttpBackendOptions {
	baseUrl: string;
	model: string;
	apiKey?: string;
	/** Extra body fields, e.g. `{ temperature: 0 }`. */
	params?: Record<string, unknown>;
}

export class HttpBackend implements Backend {
	readonly name: string;
	private readonly options: HttpBackendOptions;

	constructor(options: HttpBackendOptions) {
		this.options = options;
		this.name = `http ${options.model}`;
	}

	async complete(task: string, signal?: AbortSignal): Promise<string> {
		return this.completeRaw(buildPrompt(task), signal);
	}

	async completeRaw(text: string, signal?: AbortSignal): Promise<string> {
		const url = `${this.options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
		const response = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: this.options.model,
				stream: false,
				max_tokens: 8,
				temperature: 0,
				...this.options.params,				messages: [{ role: "user", content: text }],
			}),
			signal,
		});
		if (!response.ok) {
			const body = await response.text().catch(() => "");
			throw new Error(`HTTP ${response.status} from ${url}: ${body.slice(0, 200)}`);
		}
		const json = (await response.json()) as {
			choices?: { message?: { content?: unknown } }[];
		};
		const content = json.choices?.[0]?.message?.content;
		if (typeof content !== "string") throw new Error(`no message content in response from ${url}`);
		return content;
	}
}
