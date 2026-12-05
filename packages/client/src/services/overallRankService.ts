import { getWithCopy } from "../lib/offlineCopy";

export interface OverallRankBand {
  tier: string;
  division: number;
  lp: number;
}

export interface OverallRankResponse {
  current: OverallRankBand | null;
  peak: OverallRankBand | null;
}

export function getOverallRank(): Promise<OverallRankResponse> {
  return getWithCopy<OverallRankResponse>("/api/overall-rank");
}
