import { describe, expect, it } from "vitest";
import { expandEnv, missingEnvRefs, normalizeConfig } from "../src/config.ts";

describe("expandEnv", () => {
	it("expands $VAR and ${VAR}", () => {
		const env = { TOKEN: "abc", HOST: "example.test" };
		expect(expandEnv("$TOKEN", env)).toBe("abc");
		expect(expandEnv("${TOKEN}", env)).toBe("abc");
		expect(expandEnv("https://${HOST}/v1", env)).toBe("https://example.test/v1");
	});

	it("leaves unknown references untouched", () => {
		expect(expandEnv("$MISSING", {})).toBe("$MISSING");
		expect(expandEnv("${MISSING}", {})).toBe("${MISSING}");
	});

	it("leaves plain values alone", () => {
		expect(expandEnv("sk-literal-key", {})).toBe("sk-literal-key");
		expect(expandEnv("", {})).toBe("");
	});
});

describe("missingEnvRefs", () => {
	it("reports only unset names", () => {
		expect(missingEnvRefs("$A ${B} $C", { A: "1", C: "3" })).toEqual(["B"]);
	});

	it("returns nothing for literals", () => {
		expect(missingEnvRefs("sk-literal", {})).toEqual([]);
	});
});

describe("normalizeConfig env expansion", () => {
	it("expands apiKey and baseUrl", () => {
		const config = normalizeConfig(
			{
				classifier: {
					mode: "http",
					baseUrl: "https://${HOST}/v1",
					apiKey: "$CLASSIFIER_API_KEY",
				},
			},
			{ HOST: "api.example.test", CLASSIFIER_API_KEY: "sk-123" },
		);
		expect(config.classifier.baseUrl).toBe("https://api.example.test/v1");
		expect(config.classifier.apiKey).toBe("sk-123");
	});

	it("keeps a literal key as-is", () => {
		const config = normalizeConfig({ classifier: { mode: "http", apiKey: "sk-literal" } }, {});
		expect(config.classifier.apiKey).toBe("sk-literal");
	});
});

describe("followModelSwitch", () => {
	it("defaults to on", () => {
		expect(normalizeConfig({}, {}).followModelSwitch).toBe(true);
	});

	it("can be turned off", () => {
		expect(normalizeConfig({ followModelSwitch: false }, {}).followModelSwitch).toBe(false);
	});

	it("ignores a non-boolean value", () => {
		expect(normalizeConfig({ followModelSwitch: "no" }, {}).followModelSwitch).toBe(true);
	});
});

describe("fallbackLevel", () => {
	it("defaults to medium", () => {
		expect(normalizeConfig({}, {}).fallbackLevel).toBe("medium");
	});

	it("reads a configured level", () => {
		expect(normalizeConfig({ fallbackLevel: "high" }, {}).fallbackLevel).toBe("high");
	});

	it("clamps into the bounds", () => {
		const config = normalizeConfig({ minLevel: "low", maxLevel: "medium", fallbackLevel: "max" }, {});
		expect(config.fallbackLevel).toBe("medium");
	});

	it("ignores an unknown level", () => {
		expect(normalizeConfig({ fallbackLevel: "turbo" }, {}).fallbackLevel).toBe("medium");
	});
});
