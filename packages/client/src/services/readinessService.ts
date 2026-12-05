import { getWithCopy } from "../lib/offlineCopy";

export interface MuscleLastTrained {
  slug: string;
  lastTrainedAt: string | null;
  wasPrimary: boolean;
}

export function getReadiness(): Promise<MuscleLastTrained[]> {
  return getWithCopy<MuscleLastTrained[]>("/api/readiness");
}
