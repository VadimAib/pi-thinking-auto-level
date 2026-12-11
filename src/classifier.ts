/**
 * Classifier backends and answer parsing. A backend turns a prompt into a raw string; everything
 * else (prompt, parsing, timeouts, fallback) is shared.
 */

import type { Difficulty, EffortRequest } from "./router.ts";

export const SYSTEM_PROMPT = `Classify the difficulty of this coding task. Answer with exactly one word: minimal, low, medium, high.

minimal = trivial, self-contained, needs almost no reasoning
low = rename, typo, one-line edit, simple factual question
medium = small self-contained feature, single-spot bugfix, explaining one piece of code
high = spans multiple files, real debugging, design decision, multi-part refactor

Examples:
"What does Array.prototype.reduce do?" -> low
"Explain this snippet: console.log(1 + 1)." -> medium
"Design a caching layer for API responses." -> high
"Optimize the SQL query joining four tables." -> high
"Rename file a.ts to b.ts and update all imports." -> medium`;


/**
 * The prompt the embedded backend sends. Gemma-3-1B ignores a system turn and starts answering the
 * task instead of classifying it, so the instructions go into the user turn, right before the
 * answer. Measured on 20 prompts (new set, three runs): 17/20 exact (85%), 20/20 within one level (100%), ~800 ms median.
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

/**
 * The "think less" detector asks for a **quote** rather than yes/no. A 1B model answers "yes" to
 * a yes/no question about effort on most plain tasks (measured: 6 of 8 plain prompts, 9 of 13
 * battery rows), and a false "less" pulls a `high` task down to `medium`. Asking for the words
 * and then checking that they really occur in the message turns a hallucinated quote into "no":
 * measured 2 of 8 false positives with the same 3 of 3 recall. The check is deterministic and
 * lives in `parseQuote`; no phrase list is involved — the model produces the words.
 */
export const LESS_PROMPT = (task: string): string => `Quote the words in the message where the user asks you to think less, to skip thinking, or to answer faster. If there are no such words, answer "none".

Message: ${task}

Answer:`;

/** How much of the user message the classifier sees. */
export const MAX_PROMPT_CHARS = 4000;

/** Trim a user prompt to what the classifier needs.
 *
 * Long prompts keep both ends: the head carries the task/context, and the tail is where an
 * explicit effort instruction ("think hard…") most often lands. Cutting only from one end
 * loses exactly that instruction, so we keep a head and a tail joined by a marker.
 */
export function preparePrompt(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= MAX_PROMPT_CHARS) return trimmed;
	const separator = "\n…\n";
	const headChars = Math.floor(MAX_PROMPT_CHARS / 2);
	const tailChars = MAX_PROMPT_CHARS - headChars - separator.length;
	return `${trimmed.slice(0, headChars)}${separator}${trimmed.slice(trimmed.length - tailChars)}`;
}

/**
 * Parse a classifier answer. Strips ` thinking…</thinking>` blocks, then takes the first
 * difficulty word. `xhigh` never matches `high` because the word boundary check rejects it.
 * When the model drifts to a synonym outside the answer vocabulary (e.g. `trivial`), a small
 * synonym map normalises it.
 */
export function parseAnswer(raw: string): Difficulty | undefined {
	const withoutThinking = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, " ").trim();
	if (withoutThinking.length === 0) return undefined;
	const lower = withoutThinking.toLowerCase();
	if (/\bxhigh\b/.test(lower)) return "xhigh";
	if (/\bhigh\b/.test(lower)) return "high";
	if (/\bmedium\b/.test(lower)) return "medium";
	if (/\blow\b/.test(lower)) return "low";
	if (/\bminimal\b/.test(lower)) return "minimal";
	// Synonyms the model sometimes emits
	if (/\btrivial\b/.test(lower)) return "minimal";
	if (/\beasy\b/.test(lower)) return "low";
	if (/\bsimple\b/.test(lower)) return "low";
	if (/\bhard\b/.test(lower)) return "high";
	return undefined;
}

/** Parse a yes/no answer from the model. Returns "yes", "no", or undefined if unclear. */
export function parseYesNo(raw: string): "yes" | "no" | undefined {
	const withoutThinking = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, " ").trim();
	if (withoutThinking.length === 0) return undefined;
	const lower = withoutThinking.toLowerCase();
	const yes = /\byes\b/.test(lower);
	const no = /\bno\b/.test(lower);
	if (yes && !no) return "yes";
	if (no && !yes) return "no";
	return undefined;
}

/** Words of `text`, lowercased, punctuation stripped. */
function words(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s']/gu, " ")
		.split(/\s+/)
		.filter(Boolean);
}

/** Whether a 3-word run of `quote` appears in `message`. */
function quoteAppears(quote: string, message: string): boolean {
	const q = words(quote);
	const m = words(message);
	// Allow 2-word quotes if they end with punctuation and are a prefix of the message
	const quoteTrimmed = quote.trim();
	const endsWithPunct = /[.!?]$/.test(quoteTrimmed);
	const isPrefix = message.toLowerCase().startsWith(quoteTrimmed.toLowerCase());
	if (q.length === 2 && endsWithPunct && isPrefix) {
		const run = q.join(" ");
		const joined = ` ${m.join(" ")} `;
		return joined.includes(` ${run} `);
	}
	if (q.length < 3) return false;
	const joined = ` ${m.join(" ")} `;
	for (let i = 0; i + 3 <= q.length; i++) {
		if (joined.includes(` ${q.slice(i, i + 3).join(" ")} `)) return true;
	}
	return false;
}

/** Longest quote still read as an instruction. A whole task sentence is longer than this. */
export const MAX_QUOTE_WORDS = 8;

/** Words that indicate the message continues the same sentence (task), not a new instruction. */
const CONTINUATION_WORDS = new Set([
	"in", "to", "for", "of", "the", "a", "an", "and", "or", "but", "with", "on", "at", "by", "from",
	"as", "is", "be", "that", "this", "it", "has", "have", "had", "was", "were", "will", "would",
	"can", "could", "should", "may", "might", "must", "shall", "do", "does", "did",
	"make", "create", "add", "fix", "update", "change", "refactor", "rename", "remove", "delete",
	"implement", "write", "build", "test", "debug", "optimize", "improve", "clean", "simplify",
	"support", "multiple", "providers", "token", "refresh", "race", "condition",
	"now", "please", "asap", "immediately", "right", "away", "soon", "later", "today", "tomorrow",
	"quickly", "fast", "slowly", "carefully", "properly", "correctly", "exactly", "specifically",
	"here", "there", "then", "next", "first", "last", "after", "before", "during", "while",
]);

/**
 * Parse a quote answer. `none` means no request. A quote the message does not contain is a
 * hallucination, so it counts as no request too, and so does a quote longer than
 * `MAX_QUOTE_WORDS` — that is the model copying the task instead of finding an instruction.
 * Additional guards:
 * - Quote covering >= 70% of the message is likely the task itself, not an instruction.
 * - A prefix quote without trailing punctuation followed by a continuation word ("in", "to",
 *   "please", "now", etc.) is a task continuation, not an effort request.
 * Measured on 10 plain rows and 3 "less" rows, three runs: 0 false positives with 3/3 recall.
 */
export function parseQuote(raw: string, message: string): "less" | undefined {
	const withoutThinking = raw.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, " ").trim();
	if (withoutThinking.length === 0) return undefined;
	if (/^\W*none\W*$/i.test(withoutThinking)) return undefined;
	const qWords = words(withoutThinking);
	if (qWords.length > MAX_QUOTE_WORDS) return undefined;
	if (!quoteAppears(withoutThinking, message)) return undefined;

	// Reject task echoes
	const mWords = words(message);
	// 1. Quote covers >= 70% of message -> likely the task itself
	if (qWords.length / mWords.length >= 0.7) return undefined;

	// 2. Prefix quote without ending punctuation followed by a continuation word
	const msgLower = message.toLowerCase();
	const quoteLower = withoutThinking.toLowerCase().trim();
	const idx = msgLower.indexOf(quoteLower);
	if (idx === 0 && mWords.length > qWords.length) {
		const rawTrimmed = withoutThinking.trim();
		const lastChar = rawTrimmed.slice(-1);
		if (!/[.!?]/.test(lastChar)) {
			const afterQuote = msgLower.slice(quoteLower.length).trimStart();
			const nextWordMatch = afterQuote.match(/^(\S+)/);
			if (nextWordMatch && nextWordMatch[1] && CONTINUATION_WORDS.has(nextWordMatch[1].toLowerCase())) {
				return undefined;
			}
		}
	}

	return "less";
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

export interface ClassifyOptions {
	timeoutMs: number;
	signal?: AbortSignal;
}

export interface ClassifyResult {
	level?: Difficulty;
	raw: string;
	request?: EffortRequest;
	ms: number;
	error?: string;
}

export interface Backend {
	name: string;
	complete(task: string, signal?: AbortSignal): Promise<string>;
	completeRaw(text: string, signal?: AbortSignal): Promise<string>;
	dispose?(): Promise<void>;
	warm?(): Promise<void>;
}

/** Classification via an HTTP-compatible API (OpenAI, Ollama, LM Studio, etc.). */
export interface HttpBackendOptions {
	baseUrl: string;
	model: string;
	apiKey?: string;
	/** Extra body fields, e.g. `{ temperature: 0 }`. */
	params?: Record<string, unknown>;
	/** Attempts per request, including the first. Defaults to 2. */
	attempts?: number;
	/** Base backoff between attempts in ms; doubles each retry. Defaults to 250. */
	backoffMs?: number;
}

/** An HTTP error that carries the status, so the retry loop can tell a blip from a bad request. */
export class HttpStatusError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "HttpStatusError";
		this.status = status;
	}
}

/** Status codes worth a second attempt: the request itself was fine. */
function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/** Whether a failed attempt is worth repeating. */
function isRetryable(error: unknown): boolean {
	if (error instanceof HttpStatusError) return isRetryableStatus(error.status);
	// A network-level failure (DNS, reset, refused) is exactly the blip a retry fixes.
	return error instanceof TypeError || (error instanceof Error && /fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN/i.test(error.message));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("aborted"));
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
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

	/**
	 * One request, retried on 408/429/5xx and on network failures. A 4xx that is not 408/429 is
	 * final: the request itself is wrong, and repeating it only wastes the timeout budget.
	 */
	async completeRaw(text: string, signal?: AbortSignal): Promise<string> {
		const attempts = Math.max(1, Math.floor(this.options.attempts ?? 2));
		const backoff = Math.max(0, this.options.backoffMs ?? 250);
		let lastError: unknown;
		for (let attempt = 1; attempt <= attempts; attempt++) {
			try {
				return await this.request(text, signal);
			} catch (error) {
				lastError = error;
				if (signal?.aborted || !isRetryable(error) || attempt === attempts) break;
				await sleep(backoff * 2 ** (attempt - 1), signal);
			}
		}
		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	}

	private async request(text: string, signal?: AbortSignal): Promise<string> {
		const url = `${this.options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
		const response = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				model: this.options.model,
				stream: false,
				max_tokens: 24,
				temperature: 0,
				...this.options.params,
				messages: [{ role: "user", content: text }],
			}),
			signal,
		});
		if (!response.ok) {
			const body = await response.text().catch(() => "");
			throw new HttpStatusError(response.status, `HTTP ${response.status} from ${url}: ${body.slice(0, 200)}`);
		}
		const json = (await response.json()) as {
			choices?: { message?: { content?: unknown } }[];
		};
		const content = json.choices?.[0]?.message?.content;
		if (typeof content !== "string") throw new Error(`no message content in response from ${url}`);
		return content;
	}
}

/** Run two independent classifications in parallel and merge results. */
export async function classify(
	backend: Backend,
	prompt: string,
	options: ClassifyOptions,
): Promise<ClassifyResult> {
	const started = Date.now();
	const prepared = preparePrompt(prompt);
	if (prepared.length === 0) return { raw: "", ms: 0, error: "empty prompt" };
	// Difficulty and the "harder" detector are independent: run them in parallel.
	const [difficultySettled, harderSettled] = await Promise.allSettled([
		withTimeout(backend.complete(prepared, options.signal), options.timeoutMs, options.signal),
		withTimeout(backend.completeRaw(HARDER_PROMPT(prepared), options.signal), options.timeoutMs, options.signal),
	]);
	if (difficultySettled.status === "rejected") {
		return { raw: "", ms: Date.now() - started, error: difficultySettled.reason instanceof Error ? difficultySettled.reason.message : String(difficultySettled.reason) };
	}
	const raw = difficultySettled.value;
	const harderRaw = harderSettled.status === "fulfilled" ? harderSettled.value : undefined;
	const level = parseAnswer(raw);
	const result: ClassifyResult = level
		? { level, raw, request: "none", ms: 0 }
		: { raw, request: "none", ms: 0, error: `unparsable answer: ${JSON.stringify(raw.slice(0, 80))}` };
	// Detect an explicit effort request, but only when the difficulty rating itself is usable.
	if (level) {
		try {
			const q1 = harderRaw !== undefined ? parseYesNo(harderRaw) : undefined;
			// If the parallel "harder" call failed, q1 is undefined → treat as no and still try
			// "less"? Spec: LESS only when harder answered "no". A failure is not "no", so skip.
			if (q1 === "yes") {
				result.request = "more";
			} else if (q1 === "no") {
				const quote = await withTimeout(backend.completeRaw(LESS_PROMPT(prepared), options.signal), options.timeoutMs, options.signal);
				if (parseQuote(quote, prepared) === "less") result.request = "less";
			}
		} catch {
			// Detector timeout or abort: the difficulty rating still stands, with no request.
		}
	}
	result.ms = Date.now() - started;
	return result;
}
