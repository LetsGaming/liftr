/**
 * Plausibility ceiling for a single logged set. Rank/XP are computed straight from weightKg/reps
 * with no other upper bound, so without this a typo'd or fabricated value could inflate both
 * indefinitely. Shared so the client can clamp the stepper (the UI simply can't construct an
 * implausible value) and the server can still reject one server-side, as defense-in-depth
 * against a request that didn't go through the normal UI: a client-only clamp doesn't stop a
 * direct API call or tampered local data.
 *
 * Deliberately generous: this is a floor against garbage input (a typo's extra zero, a stray
 * tap on the stepper's fast-repeat), not a claim about what's humanly achievable: a real elite
 * lift (~500kg deadlift) stays just under the ceiling.
 */
export const MAX_PLAUSIBLE_WEIGHT_KG = 500;
export const MAX_PLAUSIBLE_REPS = 200;

export const clampReps = (reps: number, min = 0) => Math.min(MAX_PLAUSIBLE_REPS, Math.max(min, reps));
export const clampWeightKg = (weightKg: number) => Math.min(MAX_PLAUSIBLE_WEIGHT_KG, Math.max(0, weightKg));

/** A routine target as the server accepts it: at least 1 rep, and a null weight stays null. */
export const clampSetTarget = <T extends { reps: number; weightKg: number | null }>(target: T): T => ({
  ...target,
  reps: clampReps(target.reps, 1),
  weightKg: target.weightKg === null ? null : clampWeightKg(target.weightKg),
});
