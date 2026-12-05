import { api } from "../lib/api";
import { getWithCopy } from "../lib/offlineCopy";

export interface HistoryItem {
  kind: "workout" | "run";
  id: string;
  at: string;
  title: string | null;
  meta: Record<string, unknown>;
}

export interface HistoryPage {
  items: HistoryItem[];
  nextCursor: string | null;
}

export function getHistoryPage(cursor?: string | null): Promise<HistoryPage> {
  if (!cursor) return getWithCopy<HistoryPage>("/api/history?limit=20");
  return api.get<HistoryPage>(`/api/history?limit=20&cursor=${encodeURIComponent(cursor)}`);
}
