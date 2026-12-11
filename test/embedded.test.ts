import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EmbeddedBackend, llamaLogger, modelPath, type ChatSessionFactory, type LlamaLike } from "../src/embedded.ts";

const spec = { repo: "unsloth/gemma-3-1b-it-GGUF", file: "gemma-3-1b-it-Q4_K_M.gguf", family: "gemma3" as const };

/** A models directory that already holds the model file, so no download happens. */
let modelsDir: string;

beforeEach(async () => {
	modelsDir = await mkdtemp(join(tmpdir(), "pi-thinking-auto-level-"));
	await writeFile(modelPath(modelsDir, spec), "not a real model");
});

afterEach(async () => {
	await rm(modelsDir, { recursive: true, force: true });
});

function stubLlama() {
	const calls = { loadModel: 0, createContext: 0, sessions: 0, prompts: [] as string[], resets: 0, disposed: 0 };
	const llama: LlamaLike = {
		async loadModel() {
			calls.loadModel++;
			return {
				async createContext(options) {
					calls.createContext++;
					expect(options).toEqual({ contextSize: 2048, sequences: 2 });
					return {
						getSequence: () => ({ dispose: async () => {} }),
						dispose: async () => {},
					};
				},
				dispose: async () => {},
			};
		},
		dispose: async () => {
			calls.disposed++;
		},
	};
	const sessions: ChatSessionFactory = {
		wrapper: () => "wrapper",
		create(options) {
			calls.sessions++;
			expect(options.chatWrapper).toBe("wrapper");
			return {
				async prompt(text) {
					calls.prompts.push(text);
					return "medium";
				},
				resetChatHistory() {
					calls.resets++;
				},
				dispose: () => {},
			};
		},
	};
	return { llama, sessions, calls };
}

describe("EmbeddedBackend", () => {
	it("resets the chat history before every classification", async () => {
		const { llama, sessions, calls } = stubLlama();
		const backend = new EmbeddedBackend({ modelsDir, spec, loadLlama: async () => llama, sessions });
		await backend.complete("first");
		await backend.complete("second");
		expect(calls.resets).toBe(2);
		expect(calls.prompts).toHaveLength(2);
		// Each prompt is built from its own task only: no accumulated history.
		expect(calls.prompts[0]).toContain("first");
		expect(calls.prompts[0]).not.toContain("second");
		await backend.dispose();
	});

	it("loads the model once and reuses the session", async () => {
		const { llama, sessions, calls } = stubLlama();
		const backend = new EmbeddedBackend({ modelsDir, spec, loadLlama: async () => llama, sessions });
		await expect(backend.complete("first")).resolves.toBe("medium");
		await expect(backend.complete("second")).resolves.toBe("medium");
		expect(calls.loadModel).toBe(1);
		expect(calls.createContext).toBe(1);
		expect(calls.sessions).toBe(1);
		expect(calls.prompts).toHaveLength(2);
		expect(calls.prompts[0]).toContain("Task: first");
		expect(calls.prompts[0]).toMatch(/Answer:$/);
		await backend.dispose();
		expect(calls.disposed).toBe(1);
	});

	it("shares one load between concurrent calls", async () => {
		const { llama, sessions, calls } = stubLlama();
		const backend = new EmbeddedBackend({ modelsDir, spec, loadLlama: async () => llama, sessions });
		await Promise.all([backend.complete("a"), backend.complete("b"), backend.complete("c")]);
		expect(calls.loadModel).toBe(1);
	});

	it("reports its name", () => {
		const backend = new EmbeddedBackend({ modelsDir, spec });
		expect(backend.name).toBe("embedded gemma-3-1b-it-Q4_K_M");
	});

	it("warm loads a model that is already on disk", async () => {
		const { llama, sessions, calls } = stubLlama();
		const backend = new EmbeddedBackend({ modelsDir, spec, loadLlama: async () => llama, sessions });
		await backend.warm();
		expect(calls.loadModel).toBe(1);
		// The next classification reuses the warm session.
		await backend.complete("first");
		expect(calls.loadModel).toBe(1);
	});

	it("warm does not start a download", async () => {
		const empty = await mkdtemp(join(tmpdir(), "pi-thinking-auto-level-empty-"));
		const { llama, sessions, calls } = stubLlama();
		const backend = new EmbeddedBackend({ modelsDir: empty, spec, loadLlama: async () => llama, sessions });
		await expect(backend.warm()).resolves.toBeUndefined();
		expect(calls.loadModel).toBe(0);
		await rm(empty, { recursive: true, force: true });
	});
});

describe("llamaLogger", () => {
	it("drops only the control-looking token warning and forwards everything else", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const log = llamaLogger();
		log("warn", "load: control-looking token:   212 '</s>' was not control-type; this is probably a bug in the model. its type will be overridden");
		expect(warn).not.toHaveBeenCalled();
		log("warn", "falling back to CPU");
		expect(warn).toHaveBeenLastCalledWith("[node-llama-cpp] falling back to CPU");
		log("error", "failed to load model");
		expect(warn).toHaveBeenLastCalledWith("[node-llama-cpp] failed to load model");
		log("info", "loaded model");
		expect(info).toHaveBeenLastCalledWith("[node-llama-cpp] loaded model");
		warn.mockRestore();
		info.mockRestore();
	});
});
