import { localDateString, type BarWeights, type ExperienceLevel, type GymSetup, type PlateInventoryEntry, type Profile } from "@liftr/shared";
import { api } from "../lib/api";
import { getWithCopy, writeThroughCopy } from "../lib/offlineCopy";

export type { BarWeights, ExperienceLevel, GymSetup, PlateInventoryEntry, Profile };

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

export function getGymSetup(): Promise<GymSetup | null> {
  return getWithCopy<GymSetup | null>(GYM_PATH);
}

export function saveGymSetup(input: GymSetup): Promise<GymSetup> {
  return writeThroughCopy(GYM_PATH, () => api.put<GymSetup>(GYM_PATH, input));
}
