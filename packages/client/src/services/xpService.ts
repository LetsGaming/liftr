import { getWithCopy } from "../lib/offlineCopy";

export interface XpResponse {
  totalXp: number;
  level: number;
  xpIntoLevel: number;
  xpForNextLevel: number;
  progressPercent: number;
}

export function getXp(): Promise<XpResponse> {
  return getWithCopy<XpResponse>("/api/xp");
}
