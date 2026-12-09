/**
 * Classifier backends and answer parsing. A backend turns a prompt into a raw string; everything
 * else (prompt, parsing, timeouts, fallback) is shared.
 */

import type { Difficulty } from "./router.ts";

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

/** How much of the user message the classifier sees. */
export const MAX_PROMPT_CHARS = 4000;

export interface Backend {
	/** Short name for status output, e.g. `embedded gemma3-1b`. */
	readonly name: string;
	/** Raw completion for one prompt. May throw; callers handle failures. */
	complete(prompt: string, signal?: AbortSignal): Promise<string>;
	/** Release resources. */
	dispose?(): Promise<void>;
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
}

/** Trim a user prompt to what the classifier needs. */
export function preparePrompt(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= MAX_PROMPT_CHARS) return trimmed;
	return `${trimmed.slice(0, MAX_PROMPT_CHARS)}\n…`;
}

/**
 * Parse a classifier answer. Strips ` thinking…</think>` blocks, then takes the first difficulty
 * word. `xhigh` never matches `high` because the word boundary check rejects it.
 */
export function parseAnswer(raw: string): Difficulty | undefined {
	const withoutThinking = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, " ");
	const match = /\b(minimal|low|medium|high)\b/i.exec(withoutThinking);
	if (!match?.[1]) return undefined;
	return match[1].toLowerCase() as Difficulty;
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

/** Run the backend and parse its answer. Never throws. */
export async function classify(
	backend: Backend,
	prompt: string,
	options: ClassifyOptions,
): Promise<ClassifyResult> {
	const started = Date.now();
	const prepared = preparePrompt(prompt);
	if (prepared.length === 0) return { ms: 0, error: "empty prompt" };
	try {
		const raw = await withTimeout(backend.complete(prepared, options.signal), options.timeoutMs, options.signal);
		const level = parseAnswer(raw);
		const ms = Date.now() - started;
		return level ? { level, raw, ms } : { raw, ms, error: `unparsable answer: ${JSON.stringify(raw.slice(0, 80))}` };
	} catch (error) {
		return { ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
	}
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

	async complete(prompt: string, signal?: AbortSignal): Promise<string> {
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
				...this.options.params,
				messages: [{ role: "user", content: buildPrompt(prompt) }],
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
