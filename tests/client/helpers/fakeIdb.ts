/** In-memory stand-in for the `idb` package, so tests run the real lib/idb.ts. `fail` makes the
 *  next writing transaction reject, like a full or broken disk. */
export const fakeIdb = {
  stores: { outbox: new Map<string, unknown>(), activeWorkout: new Map<string, unknown>(), responses: new Map<string, unknown>(), liveRun: new Map<string, unknown>() } as Record<string, Map<string, unknown>>,
  fail: false,
  reset() {
    for (const store of Object.values(this.stores)) store.clear();
    this.fail = false;
  },
};

const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

function put(store: string, value: unknown, key?: string) {
  if (fakeIdb.fail) {
    fakeIdb.fail = false;
    return Promise.reject(new Error("write failed"));
  }
  fakeIdb.stores[store]!.set(key ?? (value as { clientId: string }).clientId, clone(value));
  return Promise.resolve();
}
const get = (store: string, key: string) => Promise.resolve(clone(fakeIdb.stores[store]!.get(key)));
const getAll = (store: string) => Promise.resolve(clone(Array.from(fakeIdb.stores[store]!.values())));
const getAllKeys = (store: string) => Promise.resolve(Array.from(fakeIdb.stores[store]!.keys()));
const del = (store: string, key: string) => Promise.resolve(void fakeIdb.stores[store]!.delete(key));

const clear = (store: string) => Promise.resolve(fakeIdb.stores[store]!.clear());

export const openDB = async () => ({
  clear,
  put,
  get,
  getAll,
  getAllKeys,
  delete: del,
  transaction: () => ({
    objectStore: (store: string) => ({
      put: (value: unknown, key?: string) => put(store, value, key),
      get: (key: string) => get(store, key),
      getAll: () => getAll(store),
      delete: (key: string) => del(store, key),
    }),
    done: Promise.resolve(),
  }),
});
