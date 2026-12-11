import { describe, expect, it } from "vitest";
import {
	clampLevel,
	continuationKind,
	continuationLevel,
	lastUserText,
	LEVELS,
	resolveEffortLevel,
	snapToSupported,
	stepLevel,
	toolResultsSinceLastUser,
	type Difficulty,
	type EffortRequest,
	type Level,
	type ToolOutcome,
} from "../src/router.ts";

const tool = (toolName: string, isError = false): ToolOutcome => ({ toolName, isError });

describe("level ordering", () => {
	it("orders levels weakest first", () => {
		expect(LEVELS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	});
});

describe("resolveEffortLevel", () => {
	it("keeps the difficulty when there is no request", () => {
		for (const level of ["minimal", "low", "medium", "high", "xhigh"] as Difficulty[]) {
			expect(resolveEffortLevel(level, "none")).toBe(level);
		}
		expect(resolveEffortLevel("medium")).toBe("medium");
	});

	it("lifts a \"more\" request into the high…xhigh band", () => {
		expect(resolveEffortLevel("minimal", "more")).toBe("high");
		expect(resolveEffortLevel("low", "more")).toBe("high");
		expect(resolveEffortLevel("medium", "more")).toBe("high");
		expect(resolveEffortLevel("high", "more")).toBe("xhigh");
		expect(resolveEffortLevel("xhigh", "more")).toBe("xhigh");
	});

	it("lowers a \"less\" request into the low…medium band", () => {
		expect(resolveEffortLevel("minimal", "less")).toBe("off");
		expect(resolveEffortLevel("low", "less")).toBe("low");
		expect(resolveEffortLevel("medium", "less")).toBe("medium");
		expect(resolveEffortLevel("high", "less")).toBe("medium");
		expect(resolveEffortLevel("xhigh", "less")).toBe("medium");
	});

	it("treats an unknown request as none", () => {
		expect(resolveEffortLevel("medium", "maybe" as EffortRequest)).toBe("medium");
	});
});

describe("clampLevel", () => {
	it("keeps a level inside the bounds", () => {
		expect(clampLevel("medium", "minimal", "high", "low")).toBe("medium");
	});

	it("raises a level below the minimum", () => {
		expect(clampLevel("off", "minimal", "high", "low")).toBe("minimal");
	});

	it("lowers a level above the maximum", () => {
		expect(clampLevel("xhigh", "minimal", "high", "low")).toBe("high");
	});

	it("uses the fallback for unknown values", () => {
		expect(clampLevel("bogus", "minimal", "high", "low")).toBe("low");
		expect(clampLevel(undefined, "minimal", "high", "medium")).toBe("medium");
	});

	it("clamps the fallback too", () => {
		expect(clampLevel(undefined, "medium", "high", "low")).toBe("medium");
	});
});

describe("stepLevel", () => {
	it("steps down one level", () => {
		expect(stepLevel("high", -1, "minimal", "high")).toBe("medium");
	});

	it("never goes below the minimum", () => {
		expect(stepLevel("minimal", -1, "minimal", "high")).toBe("minimal");
		expect(stepLevel("low", -1, "low", "high")).toBe("low");
	});

	it("never goes above the maximum", () => {
		expect(stepLevel("high", 1, "minimal", "high")).toBe("high");
	});
});

describe("snapToSupported", () => {
	it("keeps a supported level", () => {
		expect(snapToSupported("medium", ["minimal", "low", "medium", "high"])).toBe("medium");
	});

	it("snaps up to the next supported level", () => {
		expect(snapToSupported("minimal", ["low", "medium"])).toBe("low");
	});

	it("snaps down when nothing above is supported", () => {
		expect(snapToSupported("xhigh", ["minimal", "low", "medium", "high"])).toBe("high");
	});

	it("prefers the lower level on a tie", () => {
		expect(snapToSupported("medium", ["low", "high"])).toBe("low");
	});

	it("returns the level unchanged when nothing is supported", () => {
		expect(snapToSupported("medium", [])).toBe("medium");
	});

	it("maps to off for non-reasoning models", () => {
		expect(snapToSupported("high", ["off"])).toBe("off");
	});
});

describe("continuationKind", () => {
	it("treats read-only tools as read-only", () => {
		expect(continuationKind([tool("read"), tool("grep")])).toBe("read-only");
		expect(continuationKind([tool("ls"), tool("find"), tool("glob")])).toBe("read-only");
		expect(continuationKind([tool("web_search"), tool("web_fetch")])).toBe("read-only");
	});

	it("treats mutating tools as mutating", () => {
		expect(continuationKind([tool("edit")])).toBe("mutating");
		expect(continuationKind([tool("write")])).toBe("mutating");
		expect(continuationKind([tool("bash")])).toBe("mutating");
		expect(continuationKind([tool("patch")])).toBe("mutating");
	});

	it("treats a mixed batch as mutating", () => {
		expect(continuationKind([tool("read"), tool("edit")])).toBe("mutating");
	});

	it("treats any failure as failed", () => {
		expect(continuationKind([tool("read", true)])).toBe("failed");
		expect(continuationKind([tool("read"), tool("edit", true)])).toBe("failed");
	});

	it("treats unknown tools as unknown", () => {
		expect(continuationKind([tool("custom_tool")])).toBe("unknown");
		expect(continuationKind([tool("read"), tool("custom_tool")])).toBe("unknown");
	});

	it("treats an empty batch as unknown", () => {
		expect(continuationKind([])).toBe("unknown");
	});
});

describe("continuationLevel", () => {
	const bounds: [Level, Level] = ["minimal", "high"];

	it("steps down after read-only tools", () => {
		expect(continuationLevel("high", [tool("read")], ...bounds, true)).toBe("medium");
	});

	it("does not step below the minimum", () => {
		expect(continuationLevel("minimal", [tool("read")], ...bounds, true)).toBe("minimal");
		expect(continuationLevel("low", [tool("read")], "low", "high", true)).toBe("low");
	});

	it("holds the level after mutating tools", () => {
		expect(continuationLevel("high", [tool("edit")], ...bounds, true)).toBe("high");
		expect(continuationLevel("medium", [tool("bash")], ...bounds, true)).toBe("medium");
	});

	it("holds the level after a failed tool", () => {
		expect(continuationLevel("high", [tool("read", true)], ...bounds, true)).toBe("high");
	});

	it("holds the level for unknown tools", () => {
		expect(continuationLevel("high", [tool("mystery")], ...bounds, true)).toBe("high");
	});

	it("holds the level when downshifting is disabled", () => {
		expect(continuationLevel("high", [tool("read")], ...bounds, false)).toBe("high");
	});

	it("clamps the current level into the bounds", () => {
		expect(continuationLevel("xhigh", [tool("edit")], ...bounds, true)).toBe("high");
	});
});

describe("toolResultsSinceLastUser", () => {
	it("collects tool results after the last user message", () => {
		const messages = [
			{ role: "user" },
			{ role: "assistant" },
			{ role: "toolResult", toolName: "read", isError: false },
			{ role: "user" },
			{ role: "assistant" },
			{ role: "toolResult", toolName: "edit", isError: true },
		];
		expect(toolResultsSinceLastUser(messages)).toEqual([{ toolName: "edit", isError: true }]);
	});

	it("returns nothing when no tool ran since the last user message", () => {
		expect(toolResultsSinceLastUser([{ role: "user" }, { role: "assistant" }])).toEqual([]);
	});
});

describe("lastUserText", () => {
	it("reads a string prompt", () => {
		expect(lastUserText([{ role: "user", content: "hello" }])).toBe("hello");
	});

	it("joins text blocks and drops images", () => {
		const messages = [
			{
				role: "user",
				content: [
					{ type: "text", text: "first" },
					{ type: "image", data: "…" },
					{ type: "text", text: "second" },
				],
			},
		];
		expect(lastUserText(messages)).toBe("first\nsecond");
	});

	it("uses the last user message", () => {
		expect(lastUserText([{ role: "user", content: "old" }, { role: "assistant" }, { role: "user", content: "new" }])).toBe(
			"new",
		);
	});

	it("returns an empty string without a user message", () => {
		expect(lastUserText([{ role: "assistant" }])).toBe("");
	});
});
