import { getWithCopy } from "../lib/offlineCopy";

export interface PrListItem {
  id: string;
  exerciseId: string;
  exerciseSlug: string;
  exerciseName: string | null;
  kind: "e1rm" | "weight" | "reps" | "volume";
  value: number;
  achievedAt: string;
  workoutId: string | null;
}

export function getPrs(): Promise<PrListItem[]> {
  return getWithCopy<PrListItem[]>("/api/prs");
}
