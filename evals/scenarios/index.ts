import { community } from "./community";
import { household } from "./household";
import { personalCoach } from "./personal-coach";
import { softwareTeam } from "./software-team";
import { supportDesk } from "./support-desk";
import type { Scenario } from "./types";

/** Every scenario the engine is checked against. Add one for any new kind of host. */
export const SCENARIOS: readonly Scenario[] = [personalCoach, supportDesk, softwareTeam, household, community];
