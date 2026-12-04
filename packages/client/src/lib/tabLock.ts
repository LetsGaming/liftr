/**
 * Only one tab may write a shared record.
 *
 * With Web Locks the first tab holds the lock until it releases it or closes. Web Locks exist only
 * in secure contexts, so a server reached over plain HTTP has none: there the newest claim wins,
 * and the older tab stops writing (see lostWriter()).
 */
const TAB_ID = crypto.randomUUID();

interface Held {
  name: string;
  claim: Promise<boolean>;
  release?: () => void;
}

let current: Held | null = null;

export function claimWriter(name: string): Promise<boolean> {
  const locks = navigator.locks;
  if (!locks) {
    localStorage.setItem(name, TAB_ID);
    return Promise.resolve(true);
  }
  // Two callers in this tab share one request: a second request would find the lock taken.
  if (current?.name === name) return current.claim;
  releaseWriter();
  const entry: Held = { name, claim: Promise.resolve(false) };
  current = entry;
  entry.claim = new Promise<boolean>((resolve) => {
    const refused = () => {
      if (current === entry) current = null;
      resolve(false);
    };
    void locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) return refused();
        return new Promise<void>((release) => {
          entry.release = release;
          resolve(true);
        });
      })
      .catch(refused);
  });
  return entry.claim;
}

export function releaseWriter(): void {
  current?.release?.();
  current = null;
}

/** True if another tab claimed `name` after this one. Only possible without Web Locks. */
export function lostWriter(name: string): boolean {
  if (navigator.locks) return false;
  const writer = localStorage.getItem(name);
  return writer !== null && writer !== TAB_ID;
}
