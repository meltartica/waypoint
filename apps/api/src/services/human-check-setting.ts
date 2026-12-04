import type { SettingDefinition } from "./instance-settings.js";
import { HUMAN_CHECK_OPTIONS, defaultHumanCheckMode } from "./human-check-config.js";

/**
 * The registry entry for the human check, in its own file for one reason: import order.
 *
 * `instance-settings.ts` builds the registry at module load, and `human-check.ts` reads that
 * registry through `setting()`. Holding this entry in `human-check.ts` would make the two
 * modules import each other, and a circle that runs while the registry is being constructed
 * hands one side a half-built array. This file depends only on the env reader, so the edge
 * stays one-way: registry → here → env.
 *
 * Credentials are deliberately NOT a setting. The dashboard renders this registry, and a
 * widget secret is not a value to display; the description names the environment variables
 * instead, because that is where an operator looks when the widget does not appear.
 */
export const HUMAN_CHECK_SETTING: SettingDefinition = {
  key: "auth.humanCheck",
  type: "choice",
  label: "Human check",
  group: "Human check",
  description:
    "What the sign-in form asks before it accepts an attempt. Cap needs CAP_SITE_KEY and CAP_SECRET_KEY, plus CAP_REMOTE_URL for another origin. Turnstile needs TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY. A mode whose keys are missing asks for nothing.",
  options: HUMAN_CHECK_OPTIONS,
  default: () => defaultHumanCheckMode(),
};
