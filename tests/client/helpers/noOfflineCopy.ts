/** Stand-in for lib/offlineCopy.ts in service tests that mock lib/api: a plain GET.
 *  tests/client/lib/offlineCopy.test.ts covers the copy itself. */
import { api } from "~client/lib/api";

export const getWithCopy = <T>(path: string, requestPath = path) => api.get<T>(requestPath);
export const writeThroughCopy = <T>(_path: string, write: () => Promise<T>) => write();
