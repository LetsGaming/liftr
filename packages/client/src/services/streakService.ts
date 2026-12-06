import { localDateString } from "@liftr/shared";
import { getWithCopy } from "../lib/offlineCopy";

export interface StreakStatus {
  streak: number;
  tokensRemaining: number;
}

export function getStreak(): Promise<StreakStatus> {
  return getWithCopy<StreakStatus>("/api/streak", `/api/streak?date=${localDateString()}`);
}
