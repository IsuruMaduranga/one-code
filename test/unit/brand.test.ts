import { join } from "node:path";
import { describe, expect, it } from "vitest";
import data from "../../profile/brand.json" with { type: "json" };
import { type Brand, brand, brandedId, checkBrand, envName, expandHomeDir, productStateDir, sharedStateDir } from "../../extensions/lib/profile/brand.mjs";
import { sharedStateDir as sdkSharedStateDir } from "../../extensions/sdk/profile.ts";

// The typecheck's proof that the shipped brand is complete.
data satisfies Brand;

describe("brand", () => {
	it("derives ids, environment names and the state dir from the profile's brand", () => {
		expect(brandedId("system-reminder")).toBe(`${brand.idPrefix}:system-reminder`);
		expect(envName("STATE_DIR")).toBe(`${brand.envPrefix}_STATE_DIR`);
		expect(productStateDir({}, "/home/u")).toBe(join("/home/u", brand.stateDir));
		expect(productStateDir({ [envName("STATE_DIR")]: "/elsewhere" }, "/home/u")).toBe("/elsewhere");
		// A ~ the shell left alone is the home folder, never a folder named "~" in the working directory.
		expect(productStateDir({ [envName("STATE_DIR")]: "~/elsewhere" }, "/home/u")).toBe(join("/home/u", "elsewhere"));
		expect(expandHomeDir("~", "/home/u")).toBe("/home/u");
		expect(expandHomeDir("~\\x", "/home/u", "win32")).toBe(join("/home/u", "x"));
		expect(expandHomeDir("~\\x", "/home/u", "linux")).toBe("~\\x");
	});

	it("gives a profile's declarations the shared state folder through the SDK, the one rule the base uses", () => {
		// A product that names a file there (a language server's jar) copies no rule: the SDK's function is the base's own.
		expect(sdkSharedStateDir).toBe(sharedStateDir);
		expect(sdkSharedStateDir({}, "/home/u")).toBe(join("/home/u", brand.stateDir));
		expect(sdkSharedStateDir({ [envName("STATE_DIR")]: "/elsewhere" }, "/home/u")).toBe("/elsewhere");
	});

	it("rejects a brand that misses a name or spells a prefix wrongly", () => {
		expect(() => checkBrand({ ...data, name: "" })).toThrow(/"name" must be a non-empty string/);
		expect(() => checkBrand({ ...data, envPrefix: "one-code" })).toThrow(/"envPrefix" must be upper-case/);
		expect(() => checkBrand({ ...data, idPrefix: "One Code" })).toThrow(/"idPrefix" must be lower-case/);
		// The prefix also becomes an identifier, so its hyphens join words one at a time.
		for (const idPrefix of ["acme--tools", "acme-"]) expect(() => checkBrand({ ...data, idPrefix }), idPrefix).toThrow(/joined by single hyphens/);
		expect(() => checkBrand({ ...data, idPrefix: "acme-tools-2" })).not.toThrow();
		expect(() => checkBrand({ ...data, stateDir: ".BICopilot" })).toThrow(/"stateDir" must be one lower-case folder name/);
		expect(() => checkBrand({ ...data, stateDir: "a/b" })).toThrow(/"stateDir"/);
		for (const guideDir of [".", "docs/../..", "/abs", "profile/test/guide", "docs\\guide"]) expect(() => checkBrand({ ...data, guideDir }), guideDir).toThrow(/"guideDir"/);
		expect(checkBrand({ ...data, guideDir: "profile/guide" }).guideDir).toBe("profile/guide");
		// A plain word would be a protected path segment in every project.
		expect(() => checkBrand({ ...data, stateDir: "agent" })).toThrow(/starting with "\."/);
		expect(() => checkBrand({ ...data, packages: { app: "a" } })).toThrow(/"packages.extension"/);
		expect(() => checkBrand({ ...data, packageInfo: { app: data.packageInfo.app } })).toThrow(/"packageInfo.extension.description"/);
		expect(() => checkBrand({ ...data, packageInfo: { ...data.packageInfo, app: { description: "a", keywords: [1] } } })).toThrow(/"packageInfo.app.keywords"/);
		expect(checkBrand(data)).toEqual(data);
	});

	it("freezes a copy, leaving the JSON module's object for loaders that extend it (jiti adds `default`)", () => {
		expect(Object.isFrozen(brand)).toBe(true);
		expect(Object.isFrozen(brand.packageInfo.app.keywords)).toBe(true);
		expect(Object.isFrozen(data)).toBe(false);
		expect(brand).toEqual(data);
	});
});
