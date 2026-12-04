/** Limits of a stored run, shared by the server's input validation and repair and by the client's
 *  Health Connect import. */
export const RUN_LIMITS = {
  distanceMinM: 1,
  manualDistanceMaxM: 500_000,
  importDistanceMaxM: 1_000_000,
  durationMaxS: 86_400,
  elevationMinM: -2000,
  elevationMaxM: 10_000,
  heartRateMaxBpm: 300,
  pointsMax: 100_000,
  importFileMaxMiB: 10,
} as const;
