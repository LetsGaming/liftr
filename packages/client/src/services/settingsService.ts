import { localDateString } from "@liftr/shared";
import { api } from "../lib/api";
import { getWithCopy, writeThroughCopy } from "../lib/offlineCopy";

export type ExperienceLevel = "beginner" | "intermediate" | "advanced";

export interface Profile {
  sex?: "male" | "female";
  birthYear?: number;
  experienceLevel?: ExperienceLevel;
  workoutsPerWeek?: number;
}

export interface ProfileInput extends Profile {
  /** Write-only: also upserts today's bodyweightLogs entry server-side: see server's routes/settings.ts. */
  currentWeightKg?: number;
}

const PROFILE_PATH = "/api/settings/profile";
const EQUIPMENT_PATH = "/api/settings/equipment";
const GYM_PATH = "/api/settings/gym";

export function getProfile(): Promise<Profile | null> {
  return getWithCopy<Profile | null>(PROFILE_PATH);
}

export function saveProfile(input: ProfileInput): Promise<Profile> {
  // Writing the answer through matters here: without a profile, the onboarding appears again.
  const body = input.currentWeightKg === undefined ? input : { ...input, localDate: localDateString() };
  return writeThroughCopy(PROFILE_PATH, () => api.put<Profile>(PROFILE_PATH, body));
}

export async function getOwnedEquipment(): Promise<string[] | null> {
  const { equipment } = await getWithCopy<{ equipment: string[] | null }>(EQUIPMENT_PATH);
  return equipment;
}

export function saveOwnedEquipment(equipment: string[]): Promise<{ equipment: string[] }> {
  return writeThroughCopy(EQUIPMENT_PATH, () => api.put<{ equipment: string[] }>(EQUIPMENT_PATH, { equipment }));
}

export interface PlateInventoryEntry {
  weightKg: number;
  count: number;
}

/** One empty-bar weight per bar-family equipment type: a barbell, EZ-bar, trap-bar, and an
 *  adjustable-dumbbell handle each have a different typical empty weight. All optional:
 *  SetEntry.vue falls back to @liftr/shared's DEFAULT_BAR_WEIGHT_KG for whichever type isn't
 *  configured. */
export interface BarWeights {
  barbell?: number;
  "ez-bar"?: number;
  "trap-bar"?: number;
  dumbbell?: number;
}

export interface GymSetup {
  barWeights: BarWeights;
  plates: PlateInventoryEntry[];
}

export function getGymSetup(): Promise<GymSetup | null> {
  return getWithCopy<GymSetup | null>(GYM_PATH);
}

export function saveGymSetup(input: GymSetup): Promise<GymSetup> {
  return writeThroughCopy(GYM_PATH, () => api.put<GymSetup>(GYM_PATH, input));
}
