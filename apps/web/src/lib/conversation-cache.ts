/**
 * This device's copy of a conversation, so opening one is instant and re-opening one costs
 * no request at all until it changes.
 *
 * IndexedDB rather than localStorage because a transcript with segments and attachments is
 * kilobytes per turn: five of them blow the 5 MB localStorage quota, and a quota error there
 * takes the auth storage down with it. IndexedDB has no such ceiling and is asynchronous,
 * which is fine for a cache nobody is waiting on synchronously.
 *
 * The contract is deliberately narrow: the SERVER remains the only source of truth. A cached
 * entry is shown while the network answers, and replaced the moment it does - there is no
 * merge, no conflict resolution and no offline editing, because a chat that silently
 * diverges from its own transcript is worse than one that loads for another 200 ms.
 */

const DB_NAME = "waypoint-chat";
const STORE = "conversations";
const DB_VERSION = 1;

/** How many transcripts to keep on the device. */
const KEEP = 40;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    // Private mode, a full disk, a blocked upgrade: a cache is optional, so this resolves
    // null and every caller treats it as "nothing cached".
    request.onerror = () => resolve(null);
  });
}

export interface CachedConversation {
  id: string;
  /** The conversation's `updatedAt` when this was written, for the staleness check. */
  updatedAt: string;
  savedAt: number;
  detail: unknown;
}

export async function readCachedConversation(id: string): Promise<CachedConversation | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    return await new Promise((resolve) => {
      const request = db.transaction(STORE, "readonly").objectStore(STORE).get(id);
      request.onsuccess = () => resolve((request.result as CachedConversation) ?? null);
      request.onerror = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** Write one transcript, then drop the oldest entries past `KEEP`. */
export async function writeCachedConversation(entry: CachedConversation): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    await prune(db);
  } catch {
    /* A failed write costs a re-request later; never the turn. */
  } finally {
    db.close();
  }
}

async function prune(db: IDBDatabase): Promise<void> {
  await new Promise<void>((resolve) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const all = store.getAll();
    all.onsuccess = () => {
      const rows = (all.result as CachedConversation[]).sort((a, b) => b.savedAt - a.savedAt);
      for (const row of rows.slice(KEEP)) store.delete(row.id);
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

export async function clearConversationCache(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } finally {
    db.close();
  }
}

/**
 * Ask the browser to keep this origin's storage instead of evicting it under pressure.
 *
 * Chromium decides on its own heuristics; Firefox shows it as "persistent" storage. Without
 * it, a cache can be cleared exactly when it matters (a phone low on space), and the whole
 * point is to avoid re-fetching transcripts. Silent by design: there is nothing a user could
 * do with the answer to this call.
 */
export function requestPersistentStorage(): void {
  try {
    void navigator.storage?.persist?.();
  } catch {
    /* Not supported: nothing to do. */
  }
}
