import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { EmbeddedBackend, type ChatSessionFactory, type LlamaLike } from "../src/embedded.ts";

const modelsDir = fileURLToPath(new URL("./fixtures", import.meta.url));
const spec = { repo: "unsloth/gemma-3-1b-it-GGUF", file: "gemma-3-1b-it-Q4_K_M.gguf", family: "gemma3" as const };

function stubLlama() {
	const calls = { loadModel: 0, createContext: 0, sessions: 0, prompts: [] as string[], disposed: 0 };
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
				dispose: () => {},
			};
		},
	};
	return { llama, sessions, calls };
}

describe("EmbeddedBackend", () => {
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
});
