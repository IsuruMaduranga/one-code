/**
 * The profile module a launch with no choice runs, for tests that need its
 * source: `profile/index.ts`, or the folder the brand's `defaultProfile`
 * names (lib/profile/brand.mjs), where a product may have no
 * `profile/index.ts` at all. Vitest resolves the filesystem path directly;
 * an encoded file URL leaves literal %20 in a checkout path with spaces.
 */
import type { Profile } from "../../../extensions/lib/profile/profile-contract.ts";
import { PROFILE_MODULE } from "../../../extensions/lib/profile/profile.ts";

export const { profile } = (await import(PROFILE_MODULE)) as { profile: Profile };
