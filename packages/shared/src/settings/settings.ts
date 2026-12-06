import { z } from "zod";

export const SETTING_KEYS = {
  profile: "profile",
  ownedEquipment: "ownedEquipment",
  gymSetup: "gymSetup",
  defaultBodyweightKg: "defaultBodyweightKg",
} as const;

export type SettingKey = (typeof SETTING_KEYS)[keyof typeof SETTING_KEYS];

const experienceLevelSchema = z.enum(["beginner", "intermediate", "advanced"]);

export const profileSchema = z.object({
  sex: z.enum(["male", "female"]).optional(),
  birthYear: z.number().int().min(1900).max(new Date().getFullYear()).optional(),
  experienceLevel: experienceLevelSchema.optional(),
  workoutsPerWeek: z.number().int().min(1).max(14).optional(),
});
export type Profile = z.infer<typeof profileSchema>;

export const ownedEquipmentSchema = z.array(z.string());

/** Each bar family has its own empty weight and each is optional: a user who only owns a barbell
 *  has no reason to configure an EZ-bar weight. SetEntry.vue falls back to DEFAULT_BAR_WEIGHT_KG
 *  for whichever type is not set. */
export const barWeightsSchema = z.object({
  barbell: z.number().positive().max(50).optional(),
  "ez-bar": z.number().positive().max(50).optional(),
  "trap-bar": z.number().positive().max(50).optional(),
  /** The handle of an adjustable dumbbell, not a full fixed-weight dumbbell. */
  dumbbell: z.number().positive().max(10).optional(),
});
export type BarWeights = z.infer<typeof barWeightsSchema>;

export const plateInventoryEntrySchema = z.object({ weightKg: z.number().positive(), count: z.number().int().min(0) });
export type PlateInventoryEntry = z.infer<typeof plateInventoryEntrySchema>;

export const gymSetupSchema = z.object({
  barWeights: barWeightsSchema,
  plates: z.array(plateInventoryEntrySchema),
});
export type GymSetup = z.infer<typeof gymSetupSchema>;

export const defaultBodyweightKgSchema = z.number().positive().max(400);

/** The one definition of every key in the per-user `settings` table. `exportable` marks the keys
 *  that leave the server in the data export: a key that is not marked never does. */
export const SETTING_DEFINITIONS = {
  profile: { schema: profileSchema, exportable: true },
  ownedEquipment: { schema: ownedEquipmentSchema, exportable: true },
  gymSetup: { schema: gymSetupSchema, exportable: true },
  defaultBodyweightKg: { schema: defaultBodyweightKgSchema, exportable: false },
} as const satisfies Record<SettingKey, { schema: z.ZodType; exportable: boolean }>;

export type SettingValue<K extends SettingKey> = z.infer<(typeof SETTING_DEFINITIONS)[K]["schema"]>;

export const EXPORTABLE_SETTING_KEYS: readonly SettingKey[] = (Object.keys(SETTING_DEFINITIONS) as SettingKey[]).filter(
  (key) => SETTING_DEFINITIONS[key].exportable,
);

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(SETTING_DEFINITIONS, key);
}
