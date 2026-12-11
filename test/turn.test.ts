import { describe, expect, it } from "vitest";
import { routeRequest, type RouteInput, type RouteSettings, type RouterState } from "../src/decide.ts";
import type { ClassifyResult } from "../src/classifier.ts";
import type { Difficulty, EffortRequest, Level } from "../src/router.ts";

const settings: RouteSettings = {
	minLevel: "minimal",
	maxLevel: "high",
	directLevel: "low",
	downshiftContinuations: true,
};

const answer = (level: Difficulty, request?: EffortRequest): ClassifyResult => ({
	level,
	ms: 12,
	raw: level,
	...(request ? { request } : {}),
});

function classifierReturning(level: Difficulty | undefined, calls: string[] = [], request?: EffortRequest) {
	return async (prompt: string): Promise<ClassifyResult | undefined> => {
		calls.push(prompt);
		return level ? answer(level, request) : undefined;
	};
}

type Message = { role: string; content?: unknown; toolName?: string; isError?: boolean };

const user = (text: string): Message => ({ role: "user", content: text });
const assistant = (): Message => ({ role: "assistant" });
const toolResult = (toolName: string, isError = false): Message => ({ role: "toolResult", toolName, isError });

async function route(
	input: Partial<RouteInput> & Pick<RouteInput, "reason" | "messages">,
	options: {
		level?: Difficulty;
		request?: EffortRequest;
		settings?: Partial<RouteSettings>;
		fallbackLevel?: Level;
		thinkingSupported?: boolean;
		classify?: (prompt: string) => Promise<ClassifyResult | undefined>;
	} = {},
) {
	const calls: string[] = [];
	return routeRequest(
		{ selectedLevel: "medium", ...input },
		{
			settings: { ...settings, ...options.settings },
			...(options.fallbackLevel !== undefined ? { fallbackLevel: options.fallbackLevel } : {}),
			...(options.thinkingSupported !== undefined ? { thinkingSupported: options.thinkingSupported } : {}),
			classify: options.classify ?? classifierReturning(options.level, calls, options.request),
		},
	);
}

describe("user requests", () => {
	it("uses the classifier answer", async () => {
		const decision = await route({ reason: "user", messages: [user("refactor the router")] }, { level: "high" });
		expect(decision.level).toBe("high");
		expect(decision.source).toBe("classifier");
		expect(decision.classification?.level).toBe("high");
	});

	it("classifies the last user message", async () => {
		const calls: string[] = [];
		await route(
			{ reason: "user", messages: [user("old prompt"), assistant(), user("new prompt")] },
			{ classify: classifierReturning("low", calls) },
		);
		expect(calls).toEqual(["new prompt"]);
	});

	it("clamps the answer into the configured bounds", async () => {
		const decision = await route({ reason: "user", messages: [user("x")] }, { level: "high", settings: { maxLevel: "medium" } });
		expect(decision.level).toBe("medium");
	});

	it("falls back to the selected level when the classifier has no answer", async () => {
		const decision = await route({ reason: "user", messages: [user("x")] }, { level: undefined });
		expect(decision.level).toBe("medium");
		expect(decision.source).toBe("fallback");
	});

	it("falls back when the classifier throws", async () => {
		const decision = await route(
			{ reason: "user", messages: [user("x")] },
			{
				classify: async () => {
					throw new Error("model exploded");
				},
			},
		);
		expect(decision.level).toBe("medium");
		expect(decision.source).toBe("fallback");
	});

	it("clamps the fallback level too", async () => {
		const decision = await route(
			{ reason: "user", messages: [user("x")], selectedLevel: "xhigh" },
			{ level: undefined, settings: { maxLevel: "high" } },
		);
		expect(decision.level).toBe("high");
	});

	it("prefers the configured fallback over the level pi reports as selected", async () => {
		// The virtual model advertises no levels, so pi reports `off` as selected; the config
		// fallback is what the router must use when the classifier gives no answer.
		const decision = await route(
			{ reason: "user", messages: [user("x")], selectedLevel: "off" },
			{ level: undefined, fallbackLevel: "high" },
		);
		expect(decision.level).toBe("high");
		expect(decision.source).toBe("fallback");
	});

	it("clamps the configured fallback into the bounds", async () => {
		const decision = await route(
			{ reason: "user", messages: [user("x")], selectedLevel: "off" },
			{ level: undefined, fallbackLevel: "max", settings: { maxLevel: "medium" } },
		);
		expect(decision.level).toBe("medium");
	});

	it("lifts a \"more\" request into the high band", async () => {
		const decision = await route({ reason: "user", messages: [user("think hard. rename a to b")] }, { level: "low", request: "more" });
		expect(decision.level).toBe("high");
		expect(decision.source).toBe("classifier");
	});

	it("lifts a hard task to xhigh on a \"more\" request when unbounded", async () => {
		const decision = await route(
			{ reason: "user", messages: [user("think deeply. refactor the router")] },
			{ level: "high", request: "more", settings: { minLevel: "off", maxLevel: "max" } },
		);
		expect(decision.level).toBe("xhigh");
	});

	it("clamps the \"more\" band into the configured bounds", async () => {
		const decision = await route(
			{ reason: "user", messages: [user("think deeply. refactor the router")] },
			{ level: "high", request: "more" },
		);
		// The fixture bounds end at `high`: xhigh is clamped down.
		expect(decision.level).toBe("high");
	});

	it("lowers a hard task to medium on a \"less\" request", async () => {
		const decision = await route({ reason: "user", messages: [user("no need to think, just fix it")] }, { level: "high", request: "less" });
		expect(decision.level).toBe("medium");
	});

	it("keeps a soft task at low on a \"less\" request", async () => {
		const decision = await route({ reason: "user", messages: [user("quick answer please")] }, { level: "low", request: "less" });
		expect(decision.level).toBe("low");
	});

	it("ignores the request when the classifier gives no rating", async () => {
		const decision = await route({ reason: "user", messages: [user("x")] }, { level: undefined, request: "more" });
		expect(decision.level).toBe("medium");
		expect(decision.source).toBe("fallback");
	});
});

describe("continuation requests", () => {
	it("steps down after a read-only tool", async () => {
		const decision = await route({
			reason: "continuation",
			messages: [user("x"), assistant(), toolResult("read")],
			previousLevel: "high",
		});
		expect(decision.level).toBe("medium");
		expect(decision.source).toBe("downshift");
	});

	it("holds the level after a mutating tool", async () => {
		const decision = await route({
			reason: "continuation",
			messages: [user("x"), assistant(), toolResult("edit")],
			previousLevel: "high",
		});
		expect(decision.level).toBe("high");
		expect(decision.source).toBe("held");
	});

	it("holds the level after a failed tool", async () => {
		const decision = await route({
			reason: "continuation",
			messages: [user("x"), assistant(), toolResult("read", true)],
			previousLevel: "high",
		});
		expect(decision.level).toBe("high");
	});

	it("holds the level for unknown tools", async () => {
		const decision = await route({
			reason: "continuation",
			messages: [user("x"), assistant(), toolResult("mystery")],
			previousLevel: "high",
		});
		expect(decision.level).toBe("high");
	});

	it("does not downshift when disabled", async () => {
		const decision = await route(
			{ reason: "continuation", messages: [user("x"), assistant(), toolResult("read")], previousLevel: "high" },
			{ settings: { downshiftContinuations: false } },
		);
		expect(decision.level).toBe("high");
	});

	it("uses the turn level from state when there is no previous response", async () => {
		const state: RouterState = { turnLevel: "high", lastLevel: "high", requests: 3 };
		const decision = await route({
			reason: "continuation",
			messages: [user("x"), assistant(), toolResult("read")],
			state,
		});
		expect(decision.level).toBe("medium");
	});

	it("never downshifts below the minimum", async () => {
		const decision = await route(
			{ reason: "continuation", messages: [user("x"), assistant(), toolResult("read")], previousLevel: "low" },
			{ settings: { minLevel: "low" } },
		);
		expect(decision.level).toBe("low");
	});

	it("steps down to off when unbounded", async () => {
		const decision = await route(
			{ reason: "continuation", messages: [user("x"), assistant(), toolResult("read")], previousLevel: "minimal" },
			{ settings: { minLevel: "off" } },
		);
		expect(decision.level).toBe("off");
		expect(decision.source).toBe("downshift");
	});
});

describe("retry requests", () => {
	it("keeps the level of the failed attempt", async () => {
		const decision = await route({ reason: "retry", messages: [user("x")], failedLevel: "high", previousLevel: "low" });
		expect(decision.level).toBe("high");
		expect(decision.source).toBe("retry");
	});

	it("falls back to the previous level without a failed attempt", async () => {
		const decision = await route({ reason: "retry", messages: [user("x")], previousLevel: "low" });
		expect(decision.level).toBe("low");
	});

	it("clamps the retried level", async () => {
		const decision = await route(
			{ reason: "retry", messages: [user("x")], failedLevel: "high" },
			{ settings: { maxLevel: "medium" } },
		);
		expect(decision.level).toBe("medium");
	});
});

describe("direct requests", () => {
	it("uses the direct level", async () => {
		const decision = await route({ reason: "direct", messages: [] });
		expect(decision.level).toBe("low");
		expect(decision.source).toBe("direct");
	});

	it("clamps the direct level into the bounds", async () => {
		const decision = await route({ reason: "direct", messages: [] }, { settings: { directLevel: "high", maxLevel: "medium" } });
		expect(decision.level).toBe("medium");
	});

	it("does not touch the turn state", async () => {
		const state: RouterState = { turnLevel: "high", lastLevel: "high", requests: 2 };
		const decision = await route({ reason: "direct", messages: [], state });
		expect(decision.state).toEqual(state);
	});
});

describe("state", () => {
	it("starts a fresh state on the first request", async () => {
		const decision = await route({ reason: "user", messages: [user("x")] }, { level: "low" });
		expect(decision.state).toEqual({ turnLevel: "low", lastLevel: "low", requests: 1 });
	});

	it("counts requests and tracks the level", async () => {
		const state: RouterState = { turnLevel: "high", lastLevel: "high", requests: 4 };
		const decision = await route({ reason: "continuation", messages: [user("x"), toolResult("read")], state, previousLevel: "high" });
		expect(decision.state).toEqual({ turnLevel: "medium", lastLevel: "medium", requests: 5 });
	});
});

describe("a target without thinking support", () => {
	it("skips the classifier and routes off for a user request", async () => {
		let classified = 0;
		const decision = await route(
			{
				reason: "user",
				messages: [user("think hard. rename a to b")],
				state: { turnLevel: "high", lastLevel: "high", requests: 3 },
			},
			{
				level: "low",
				request: "more",
				thinkingSupported: false,
				classify: async () => {
					classified++;
					return undefined;
				},
			},
		);
		expect(decision.level).toBe("off");
		expect(decision.source).toBe("no-thinking");
		expect(classified).toBe(0);
		expect(decision.state.requests).toBe(4);
	});

	it("routes continuations and retries to off as well", async () => {
		const cont = await route(
			{ reason: "continuation", messages: [user("x"), toolResult("read")], previousLevel: "high" },
			{ thinkingSupported: false },
		);
		expect(cont.level).toBe("off");
		expect(cont.source).toBe("no-thinking");
		const retry = await route({ reason: "retry", messages: [user("x")], failedLevel: "high" }, { thinkingSupported: false });
		expect(retry.level).toBe("off");
		expect(retry.source).toBe("no-thinking");
	});

	it("leaves the turn state untouched for direct requests", async () => {
		const state: RouterState = { turnLevel: "high", lastLevel: "high", requests: 2 };
		const decision = await route({ reason: "direct", messages: [], state }, { thinkingSupported: false });
		expect(decision.level).toBe("off");
		expect(decision.state).toEqual(state);
	});
});

describe("a full turn", () => {
	it("user → read → read → edit → bash", async () => {
		const levels: Level[] = [];
		const sources: string[] = [];
		const messages: Message[] = [user("Add a --dry-run flag to the CLI and cover it with a test")];
		let state: RouterState | undefined;
		let previousLevel: Level | undefined;

		const steps: { reason: RouteInput["reason"]; tool?: string }[] = [
			{ reason: "user" },
			{ reason: "continuation", tool: "read" },
			{ reason: "continuation", tool: "read" },
			{ reason: "continuation", tool: "edit" },
			{ reason: "continuation", tool: "bash" },
		];

		for (const step of steps) {
			// The transcript grows as the turn progresses: the assistant reply, then the tool result.
			if (step.tool) messages.push(assistant(), toolResult(step.tool));
			const decision = await route({ reason: step.reason, messages, state, previousLevel }, { level: "high" });
			levels.push(decision.level);
			sources.push(decision.source);
			state = decision.state;
			previousLevel = decision.level;
		}

		expect(levels).toEqual(["high", "medium", "low", "low", "low"]);
		expect(sources).toEqual(["classifier", "downshift", "downshift", "held", "held"]);
		expect(state?.requests).toBe(5);
	});

	it("holds the level when a read fails mid-turn", async () => {
		const messages: Message[] = [user("debug the failing test")];
		const first = await route({ reason: "user", messages }, { level: "high" });
		messages.push(assistant(), toolResult("read", true));
		const second = await route({ reason: "continuation", messages, state: first.state, previousLevel: first.level });
		expect(second.level).toBe("high");
	});
});
