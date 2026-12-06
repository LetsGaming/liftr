/**
 * Feature: onboarding setup guide ("gender, age, weight, prior experience... workouts per
 * week") + owned-equipment filtering. Backed by the existing generic `settings` k/v table
 * (already used for defaultBodyweightKg) rather than dedicated tables: the table is user-scoped
 * (see docs/adr/0006-multi-user-hardening.md), but with no login yet there's exactly one resolved
 * identity, so a plain k/v row per key still models it with no schema change needed.
 */
import type { LiftrDb } from "@liftr/db";
import {
  creditedDay,
  gymSetupSchema,
  localDateSchema,
  ownedEquipmentSchema,
  profileSchema,
  SETTING_KEYS,
  type Profile,
} from "@liftr/shared";
import { z } from "zod";
import { upsertBodyweightLog } from "../repositories/bodyweightRepository.js";
import { readSetting, writeSetting } from "../repositories/settingsRepository.js";
import type { ZodFastifyInstance } from "../types.js";

const profileInput = profileSchema.extend({
  /** Convenience: also upserts today's bodyweightLogs entry (same field rankEngine.ts reads
   *  for load_ratio ranks): the onboarding guide asks for weight once, not twice. */
  currentWeightKg: z.number().positive().max(400).optional(),
  /** The day of that weight on the client. */
  localDate: localDateSchema,
});

const profileResponse = profileSchema;

const equipmentInput = z.object({ equipment: ownedEquipmentSchema });
const equipmentResponse = z.object({ equipment: ownedEquipmentSchema.nullable() });

const gymSetupResponse = gymSetupSchema.nullable();

export function registerSettingsRoutes(app: ZodFastifyInstance, db: LiftrDb) {
  // GET /api/settings/profile: null until the onboarding guide has been completed once.
  app.get("/api/settings/profile", { schema: { response: { 200: profileResponse.nullable() } } }, async (req) => {
    return readSetting(db, req.userId, SETTING_KEYS.profile);
  });

  // PUT /api/settings/profile: onboarding guide's save, and ProfilePage.vue's later edits.
  app.put(
    "/api/settings/profile",
    { schema: { body: profileInput, response: { 200: profileResponse } } },
    async (req) => {
      const { currentWeightKg, localDate, ...profile } = req.body;

      const existing = await readSetting(db, req.userId, SETTING_KEYS.profile);
      const merged: Profile = { ...existing, ...profile };
      await writeSetting(db, req.userId, SETTING_KEYS.profile, merged);

      if (currentWeightKg != null) {
        const today = creditedDay(localDate, new Date());
        await upsertBodyweightLog(db, req.userId, today, currentWeightKg);
      }

      return merged;
    },
  );

  // GET /api/settings/equipment: null (not []) until the user has actually set anything, so
  // the client can tell "never configured, don't filter" apart from "configured to own nothing".
  app.get("/api/settings/equipment", { schema: { response: { 200: equipmentResponse } } }, async (req) => {
    return { equipment: await readSetting(db, req.userId, SETTING_KEYS.ownedEquipment) };
  });

  app.put(
    "/api/settings/equipment",
    { schema: { body: equipmentInput, response: { 200: equipmentInput } } },
    async (req) => {
      await writeSetting(db, req.userId, SETTING_KEYS.ownedEquipment, req.body.equipment);
      return req.body;
    },
  );

  // GET/PUT /api/settings/gym: bar weight + owned plate counts. Null until configured, same
  // "not yet set" vs "set to nothing" distinction as equipment above (plates.ts callers fall
  // back to the unlimited-standard-set calculator while this is null).
  app.get("/api/settings/gym", { schema: { response: { 200: gymSetupResponse } } }, async (req) => {
    return readSetting(db, req.userId, SETTING_KEYS.gymSetup);
  });

  app.put("/api/settings/gym", { schema: { body: gymSetupSchema, response: { 200: gymSetupSchema } } }, async (req) => {
    await writeSetting(db, req.userId, SETTING_KEYS.gymSetup, req.body);
    return req.body;
  });
}
