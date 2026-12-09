import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, HttpBackend, parseAnswer, preparePrompt, withTimeout, type Backend } from "../src/classifier.ts";
import { downloadUrl, ensureModel, formatChat, modelPath } from "../src/embedded.ts";
import { DEFAULT_CONFIG, normalizeConfig } from "../src/config.ts";

describe("parseAnswer", () => {
	it("reads a bare answer", () => {
		expect(parseAnswer("high")).toBe("high");
		expect(parseAnswer("minimal")).toBe("minimal");
	});

	it("ignores surrounding whitespace and punctuation", () => {
		expect(parseAnswer("  medium.\n")).toBe("medium");
		expect(parseAnswer("Answer: low")).toBe("low");
	});

	it("is case insensitive", () => {
		expect(parseAnswer("HIGH")).toBe("high");
	});

	it("strips thinking blocks", () => {
		expect(parseAnswer("<think>this is a high level task</think>low")).toBe("low");
		expect(parseAnswer("<thinking>medium</thinking>minimal")).toBe("minimal");
	});

	it("does not match xhigh as high", () => {
		expect(parseAnswer("xhigh")).toBeUndefined();
		expect(parseAnswer("xhigh high")).toBe("high");
	});

	it("returns undefined for an unusable answer", () => {
		expect(parseAnswer("")).toBeUndefined();
		expect(parseAnswer("I think this is complicated")).toBeUndefined();
	});
});

describe("preparePrompt", () => {
	it("trims the prompt", () => {
		expect(preparePrompt("  hello  ")).toBe("hello");
	});

	it("truncates long prompts", () => {
		const prepared = preparePrompt("x".repeat(10_000));
		expect(prepared.length).toBeLessThan(4100);
		expect(prepared.endsWith("…")).toBe(true);
	});
});

describe("withTimeout", () => {
	it("resolves before the timeout", async () => {
		await expect(withTimeout(Promise.resolve(1), 1000)).resolves.toBe(1);
	});

	it("rejects after the timeout", async () => {
		await expect(withTimeout(new Promise(() => {}), 10)).rejects.toThrow(/timed out/);
	});

	it("rejects when the signal aborts", async () => {
		const controller = new AbortController();
		const promise = withTimeout(new Promise(() => {}), 1000, controller.signal);
		controller.abort();
		await expect(promise).rejects.toThrow(/aborted/);
	});
});

describe("classify", () => {
	const backend = (complete: Backend["complete"]): Backend => ({ name: "test", complete });

	it("parses the backend answer", async () => {
		const result = await classify(backend(async () => "medium"), "do the thing", { timeoutMs: 1000 });
		expect(result.level).toBe("medium");
		expect(result.error).toBeUndefined();
	});

	it("reports an unparsable answer", async () => {
		const result = await classify(backend(async () => "no idea"), "do the thing", { timeoutMs: 1000 });
		expect(result.level).toBeUndefined();
		expect(result.error).toMatch(/unparsable/);
	});

	it("reports a backend failure", async () => {
		const result = await classify(
			backend(async () => {
				throw new Error("connection refused");
			}),
			"do the thing",
			{ timeoutMs: 1000 },
		);
		expect(result.level).toBeUndefined();
		expect(result.error).toBe("connection refused");
	});

	it("times out a slow backend", async () => {
		const result = await classify(backend(() => new Promise(() => {})), "do the thing", { timeoutMs: 10 });
		expect(result.level).toBeUndefined();
		expect(result.error).toMatch(/timed out/);
	});

	it("skips an empty prompt", async () => {
		const result = await classify(backend(async () => "high"), "   ", { timeoutMs: 1000 });
		expect(result.level).toBeUndefined();
		expect(result.error).toBe("empty prompt");
	});
});

describe("chat templates", () => {
	it("wraps gemma3 prompts", () => {
		const template = formatChat("gemma3", "SYS", "USER");
		expect(template.prompt).toBe("<start_of_turn>user\nSYS\n\nUSER<end_of_turn>\n<start_of_turn>model\n");
		expect(template.stop).toEqual(["<end_of_turn>"]);
	});

	it("disables qwen3 thinking", () => {
		const template = formatChat("qwen3", "SYS", "USER");
		expect(template.prompt).toContain("/no_think");
		expect(template.stop).toEqual(["<|im_end|>"]);
	});

	it("uses the phi4 separators", () => {
		const template = formatChat("phi4", "SYS", "USER");
		expect(template.prompt).toBe(
			"<|im_start|>system<|im_sep|>SYS<|im_end|><|im_start|>user<|im_sep|>USER<|im_end|><|im_start|>assistant<|im_sep|>",
		);
	});

	it("is the same template the classifier uses", () => {
		expect(formatChat("chatml", "SYS", "USER").prompt).toContain("<|im_start|>system\nSYS<|im_end|>");
	});
});

describe("model files", () => {
	const spec = { repo: "unsloth/gemma-3-1b-it-GGUF", file: "gemma-3-1b-it-Q4_K_M.gguf", family: "gemma3" as const };

	it("builds the download URL", () => {
		expect(downloadUrl(spec)).toBe(
			"https://huggingface.co/unsloth/gemma-3-1b-it-GGUF/resolve/main/gemma-3-1b-it-Q4_K_M.gguf?download=true",
		);
	});

	it("places the model in the models directory", () => {
		expect(modelPath("/models", spec)).toMatch(/gemma-3-1b-it-Q4_K_M\.gguf$/);
	});

	describe("ensureModel", () => {
		let modelsDir: string;

		beforeEach(async () => {
			modelsDir = await mkdtemp(join(tmpdir(), "pi-thinking-auto-level-"));
		});

		afterEach(async () => {
			await rm(modelsDir, { recursive: true, force: true });
		});

		it("skips the download when the file exists", async () => {
			const existing = modelPath(modelsDir, spec);
			await writeFile(existing, "not a real model");
			await expect(ensureModel({ modelsDir, spec })).resolves.toBe(existing);
		});

		it("downloads a missing file", async () => {
			const original = globalThis.fetch;
			globalThis.fetch = (async () => new Response("gguf bytes", { status: 200 })) as typeof fetch;
			try {
				const path = await ensureModel({ modelsDir, spec });
				expect(path).toBe(modelPath(modelsDir, spec));
				await expect(readFile(path, "utf8")).resolves.toBe("gguf bytes");
			} finally {
				globalThis.fetch = original;
			}
		});

		it("fails on an HTTP error", async () => {
			const original = globalThis.fetch;
			globalThis.fetch = (async () => new Response("nope", { status: 404 })) as typeof fetch;
			try {
				await expect(ensureModel({ modelsDir, spec })).rejects.toThrow(/HTTP 404/);
			} finally {
				globalThis.fetch = original;
			}
		});
	});
});

describe("config", () => {
	it("uses defaults for an empty file", () => {
		const config = normalizeConfig({});
		expect(config.classifier.mode).toBe("embedded");
		expect(config.classifier.model).toBe("gemma3-1b");
		expect(config.classifier.timeoutMs).toBe(2500);
		expect(config.minLevel).toBe("minimal");
		expect(config.maxLevel).toBe("high");
		expect(config.directLevel).toBe("low");
		expect(config.downshiftContinuations).toBe(true);
		expect(config.showStatus).toBe(true);
		expect(Object.keys(config.classifier.models)).toEqual(expect.arrayContaining(["gemma3-1b", "qwen3-0.6b"]));
	});

	it("reads a full config", () => {
		const config = normalizeConfig({
			classifier: { mode: "http", model: "qwen3-0.6b", baseUrl: "http://127.0.0.1:11434/v1", timeoutMs: 1000 },
			minLevel: "low",
			maxLevel: "medium",
			directLevel: "minimal",
			downshiftContinuations: false,
			showStatus: false,
		});
		expect(config.classifier.mode).toBe("http");
		expect(config.classifier.model).toBe("qwen3-0.6b");
		expect(config.classifier.baseUrl).toBe("http://127.0.0.1:11434/v1");
		expect(config.minLevel).toBe("low");
		expect(config.maxLevel).toBe("medium");
		expect(config.directLevel).toBe("low");
		expect(config.downshiftContinuations).toBe(false);
		expect(config.showStatus).toBe(false);
	});

	it("adds a custom model", () => {
		const config = normalizeConfig({
			classifier: { models: { "my-model": { repo: "me/model-GGUF", file: "model.gguf", family: "chatml" } } },
		});
		expect(config.classifier.models["my-model"]).toEqual({ repo: "me/model-GGUF", file: "model.gguf", family: "chatml" });
		expect(config.classifier.models["gemma3-1b"]).toBeDefined();
	});

	it("ignores a model entry without repo or file", () => {
		const config = normalizeConfig({ classifier: { models: { broken: { family: "chatml" } } } });
		expect(config.classifier.models.broken).toBeUndefined();
	});

	it("swaps inverted bounds", () => {
		const config = normalizeConfig({ minLevel: "high", maxLevel: "low" });
		expect(config.minLevel).toBe("low");
		expect(config.maxLevel).toBe("high");
	});

	it("replaces bad values with defaults", () => {
		const config = normalizeConfig({ minLevel: "nonsense", maxLevel: 42, classifier: { timeoutMs: -1, mode: "carrier-pigeon" } });
		expect(config.minLevel).toBe(DEFAULT_CONFIG.minLevel);
		expect(config.maxLevel).toBe(DEFAULT_CONFIG.maxLevel);
		expect(config.classifier.timeoutMs).toBe(DEFAULT_CONFIG.classifier.timeoutMs);
		expect(config.classifier.mode).toBe("embedded");
	});

	it("clamps the direct level into the bounds", () => {
		const config = normalizeConfig({ minLevel: "medium", maxLevel: "high", directLevel: "minimal" });
		expect(config.directLevel).toBe("medium");
	});
});

describe("HttpBackend", () => {
	it("posts an OpenAI-compatible chat completion", async () => {
		const requests: { url: string; body: unknown; headers: unknown }[] = [];
		const original = globalThis.fetch;
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			requests.push({ url, body: JSON.parse(String(init.body)), headers: init.headers });
			return new Response(JSON.stringify({ choices: [{ message: { content: "high" } }] }), { status: 200 });
		}) as typeof fetch;
		try {
			const backend = new HttpBackend({ baseUrl: "http://127.0.0.1:11434/v1/", model: "gemma3:1b", apiKey: "secret" });
			await expect(backend.complete("rename a variable")).resolves.toBe("high");
			expect(requests[0]?.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
			expect((requests[0]?.headers as Record<string, string>).authorization).toBe("Bearer secret");
			const body = requests[0]?.body as { model: string; messages: { role: string; content: string }[] };
			expect(body.model).toBe("gemma3:1b");
			expect(body.messages).toHaveLength(1);
			expect(body.messages[0]?.role).toBe("user");
			expect(body.messages[0]?.content).toContain("Task: rename a variable");
		} finally {
			globalThis.fetch = original;
		}
	});

	it("throws on an HTTP error", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () => new Response("nope", { status: 500 })) as typeof fetch;
		try {
			const backend = new HttpBackend({ baseUrl: "http://127.0.0.1:11434/v1", model: "m" });
			await expect(backend.complete("x")).rejects.toThrow(/HTTP 500/);
		} finally {
			globalThis.fetch = original;
		}
	});
});
