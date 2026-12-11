/**
 * Embedded classifier backend: node-llama-cpp running a small GGUF model inside the pi process.
 * The model is downloaded on first use into the agent directory.
 */

import { createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Backend } from "./classifier.ts";
import { buildPrompt } from "./classifier.ts";

export type ChatFamily = "gemma3" | "qwen3" | "phi4" | "chatml";

export interface ModelSpec {
	repo: string;
	file: string;
	family: ChatFamily;
	/** Approximate download size, shown in status output. */
	sizeMb?: number;
}

export const DEFAULT_MODELS: Record<string, ModelSpec> = {
	"gemma3-1b": {
		repo: "unsloth/gemma-3-1b-it-GGUF",
		file: "gemma-3-1b-it-Q4_K_M.gguf",
		family: "gemma3",
		sizeMb: 769,
	},
	"qwen3-0.6b": {
		repo: "unsloth/Qwen3-0.6B-GGUF",
		file: "Qwen3-0.6B-Q4_K_M.gguf",
		family: "qwen3",
		sizeMb: 378,
	},
};

export interface ChatTemplate {
	prompt: string;
	stop: string[];
}

/** Wrap the classifier system prompt and the user prompt in the model's chat template. */
export function formatChat(family: ChatFamily, system: string, user: string): ChatTemplate {
	switch (family) {
		case "gemma3":
			return {
				prompt: `<start_of_turn>user\n${system}\n\n${user}<end_of_turn>\n<start_of_turn>model\n`,
				stop: ["<end_of_turn>"],
			};
		case "qwen3":
			// `/no_think` keeps Qwen3 from emitting a reasoning block: 200 ms instead of 2–9 s.
			return {
				prompt: `<|im_start|>system\n${system}<|im_end|>\n<|im_start|>user\n${user}<|im_end|>\n<|im_start|>assistant\n/no_think\n`,
				stop: ["<|im_end|>"],
			};
		case "phi4":
			return {
				prompt: `<|im_start|>system<|im_sep|>${system}<|im_end|><|im_start|>user<|im_sep|>${user}<|im_end|><|im_start|>assistant<|im_sep|>`,
				stop: ["<|im_end|>"],
			};
		case "chatml":
			return {
				prompt: `<|im_start|>system\n${system}<|im_end|>\n<|im_start|>user\n${user}<|im_end|>\n<|im_start|>assistant\n`,
				stop: ["<|im_end|>"],
			};
	}
}

/** Local path of a model file inside `modelsDir`. */
export function modelPath(modelsDir: string, spec: ModelSpec): string {
	return join(modelsDir, spec.file);
}

/** Hugging Face download URL for a single file of a repo. */
export function downloadUrl(spec: ModelSpec): string {
	return `https://huggingface.co/${spec.repo}/resolve/main/${spec.file}?download=true`;
}

export interface EnsureModelOptions {
	modelsDir: string;
	spec: ModelSpec;
	onProgress?: (message: string) => void;
	signal?: AbortSignal;
}

/** Download the model file unless it is already there. Returns its path. */
export async function ensureModel(options: EnsureModelOptions): Promise<string> {
	const path = modelPath(options.modelsDir, options.spec);
	try {
		const info = await stat(path);
		if (info.size > 0) return path;
	} catch {
		// not downloaded yet
	}
	await mkdir(dirname(path), { recursive: true });
	const partial = `${path}.part`;
	const url = downloadUrl(options.spec);
	options.onProgress?.(`downloading ${options.spec.file} (${options.spec.sizeMb ?? "?"} MB) from ${options.spec.repo}`);
	const response = await fetch(url, { signal: options.signal, redirect: "follow" });
	if (!response.ok || !response.body) {
		throw new Error(`download failed: HTTP ${response.status} for ${url}`);
	}
	await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(partial), {
		signal: options.signal,
	});
	await rename(partial, path).catch(async (error) => {
		await rm(partial, { force: true });
		throw error;
	});
	options.onProgress?.(`downloaded ${options.spec.file}`);
	return path;
}

/** The subset of node-llama-cpp this backend uses. Kept structural so tests can stub it. */
export interface LlamaLike {
	loadModel(options: { modelPath: string; gpuLayers?: number | "auto" | "max" }): Promise<LlamaModelLike>;
	dispose?(): Promise<void>;
}

export interface LlamaModelLike {
	createContext(options: { contextSize?: number; sequences?: number }): Promise<LlamaContextLike>;
	dispose?(): Promise<void>;
}

export interface LlamaContextLike {
	getSequence(): LlamaSequenceLike;
	dispose?(): Promise<void>;
}

export interface LlamaSequenceLike {
	dispose?(): Promise<void>;
}

/** One chat session over a context sequence. */
export interface ChatSessionLike {
	prompt(text: string, options?: Record<string, unknown>): Promise<string>;
	/**
	 * Drop the accumulated chat history back to the initial state. node-llama-cpp's
	 * `LlamaChatSession` remembers every user/model exchange, which is wrong for a
	 * stateless classifier.
	 */
	resetChatHistory?(): void;
	dispose?(): void;
}

export interface ChatSessionFactory {
	create(options: { contextSequence: LlamaSequenceLike; chatWrapper?: unknown }): ChatSessionLike;
	/** Chat wrapper for a family, or `undefined` to let node-llama-cpp pick one. */
	wrapper(family: ChatFamily): unknown;
}

export interface EmbeddedBackendOptions {
	modelsDir: string;
	spec: ModelSpec;
	family?: ChatFamily;
	/** Injected for tests; defaults to importing `node-llama-cpp`. */
	loadLlama?: () => Promise<LlamaLike>;
	/** Injected for tests; defaults to `LlamaChatSession` from node-llama-cpp. */
	sessions?: ChatSessionFactory;
	onProgress?: (message: string) => void;
	/** Layers to offload. Defaults to `"auto"`. */
	gpuLayers?: number | "auto" | "max";
}

/**
 * Runs the classifier model in-process. The model, its context and one chat session are created
 * lazily on the first classification and reused afterwards.
 */
export class EmbeddedBackend implements Backend {
	readonly name: string;
	private readonly options: EmbeddedBackendOptions;
	private llama?: LlamaLike;
	private model?: LlamaModelLike;
	private context?: LlamaContextLike;
	private session?: ChatSessionLike;
	private loading?: Promise<void>;
	/**
	 * Serialises prompts. One `LlamaChatSession` cannot answer two prompts at once: the second
	 * call's `resetChatHistory()` wipes the first call's context mid-generation, and the answers
	 * come back wrong (measured: "Think hard before answering" flips from `yes` to `no` when the
	 * difficulty question runs concurrently). `classify()` runs two questions in parallel, so the
	 * queue is what keeps that safe.
	 */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(options: EmbeddedBackendOptions) {
		this.options = options;
		this.name = `embedded ${options.spec.file.replace(/\.gguf$/i, "")}`;
	}

	/**
	 * Load the model without classifying anything. Returns immediately when the file is not on disk
	 * yet: a download is not a warm-up, and blocking the first request on it would be worse than
	 * letting that request fall back while the download continues in the background.
	 */
	async warm(): Promise<void> {
		if (!existsSync(modelPath(this.options.modelsDir, this.options.spec))) return;
		await this.load();
	}

	private async load(): Promise<void> {
		if (this.session) return;
		if (this.loading) return this.loading;
		this.loading = (async () => {
			const path = await ensureModel({
				modelsDir: this.options.modelsDir,
				spec: this.options.spec,
				onProgress: this.options.onProgress,
			});
			const llama = await (this.options.loadLlama ?? defaultLoadLlama)();
			this.llama = llama;
			this.model = await llama.loadModel({ modelPath: path, gpuLayers: this.options.gpuLayers ?? "auto" });
			// `sequences: 2` avoids "No sequences left" when a previous sequence is still alive.
			// 4096, not 2048: a 4000-character prompt is up to ~4000 tokens in CJK (measured with the
			// model's own tokenizer: 3964 for the `harder` question, 2099 for Arabic), which does not
			// fit 2048. The worst case is ~4000 tokens of prompt plus 8 of answer.
			this.context = await this.model.createContext({ contextSize: 4096, sequences: 2 });
			const sessions = this.options.sessions ?? (await defaultSessions());
			const family = this.options.family ?? this.options.spec.family;
			this.session = sessions.create({
				contextSequence: this.context.getSequence(),
				chatWrapper: sessions.wrapper(family),
			});
		})();
		try {
			await this.loading;
		} catch (error) {
			// A failed load must not leave half-built state behind: the next `load()` would see a
			// non-empty `this.llama`/`this.model` and skip re-creating them, or leak a llama instance
			// that was never disposed. Release what was built, then let the error through.
			await this.release();
			throw error;
		} finally {
			this.loading = undefined;
		}
	}

	/** Dispose everything built so far, ignoring failures. */
	private async release(): Promise<void> {
		this.session?.dispose?.();
		await this.context?.dispose?.().catch(() => undefined);
		await this.model?.dispose?.().catch(() => undefined);
		await this.llama?.dispose?.().catch(() => undefined);
		this.session = undefined;
		this.context = undefined;
		this.model = undefined;
		this.llama = undefined;
	}

	async complete(task: string, _signal?: AbortSignal): Promise<string> {
		return this.completeRaw(buildPrompt(task));
	}

	async completeRaw(text: string, _signal?: AbortSignal): Promise<string> {
		const run = this.queue.then(() => this.promptNow(text));
		// Keep the chain alive after a failure: a rejected link would poison every later call.
		this.queue = run.catch(() => undefined);
		return run;
	}

	private async promptNow(text: string): Promise<string> {
		await this.load();
		const session = this.session;
		if (!session) throw new Error("classifier model is not loaded");
		// The classifier is stateless: each prompt must be judged on its own. The session
		// would otherwise accumulate every earlier exchange (and its `high`/`medium` answers)
		// into the context, eventually overflowing the window and degrading later calls.
		session.resetChatHistory?.();
		return session.prompt(text, {
			// 8 was enough for a one-word answer; the "less" detector now asks for a quote, and a
			// quote needs room. Generation still stops at the chat template's stop token.
			maxTokens: 24,
			temperature: 0,
			trimWhitespaceSuffix: true,
		});
	}

	async dispose(): Promise<void> {
		await this.release();
	}
}

/**
 * Logger for node-llama-cpp that mirrors the default console logger but drops one
 * harmless warning llama.cpp prints at model load: for GGUF files where a
 * control-looking token (e.g. `</s>`) is missing the control flag in the
 * tokenizer metadata, it logs `control-looking token ... its type will be
 * overridden` and fixes the type itself. That message is dropped; everything
 * else is forwarded to the console exactly like the default logger.
 */
export function llamaLogger() {
	return (level: string, message: string) => {
		if (level === "warn" && message.includes("control-looking token")) return;
		const line = `[node-llama-cpp] ${message}`;
		if (level === "debug") console.debug(line);
		else if (level === "info" || level === "log") console.info(line);
		else console.warn(line);
	};
}

async function defaultLoadLlama(): Promise<LlamaLike> {
	const module = (await import("node-llama-cpp")) as unknown as {
		getLlama(options?: Record<string, unknown>): Promise<LlamaLike>;
	};
	return module.getLlama({ gpu: "auto", logger: llamaLogger() });
}

async function defaultSessions(): Promise<ChatSessionFactory> {
	const module = (await import("node-llama-cpp")) as unknown as {
		LlamaChatSession: new (options: Record<string, unknown>) => ChatSessionLike;
		GemmaChatWrapper: new () => unknown;
		QwenChatWrapper: new (options?: Record<string, unknown>) => unknown;
		ChatMLChatWrapper: new () => unknown;
	};
	return {
		create: (options) => new module.LlamaChatSession(options),
		wrapper(family) {
			switch (family) {
				case "gemma3":
					return new module.GemmaChatWrapper();
				case "qwen3":
					// `thoughts: "discourage"` keeps Qwen3 from spending seconds on a reasoning block.
					return new module.QwenChatWrapper({ thoughts: "discourage" });
				case "phi4":
				case "chatml":
					return new module.ChatMLChatWrapper();
			}
		},
	};
}
