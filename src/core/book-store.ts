/**
 * book-store — the browser's own copy of each opened book.
 *
 * A book is 10–100 MB. Browsers do not keep files that large in their ordinary
 * cache, so without this every open downloaded the whole book again.
 *
 * Here the file is kept in the browser's database (IndexedDB) together with the
 * version tag the server gave it (its ETag: the file's size + change time).
 * On every open the server is asked one small question — "is it still that
 * version?":
 *   - yes (304, a few bytes)  → the kept copy is opened, nothing is downloaded;
 *   - no  (200, the new file) → it is downloaded once and replaces the copy.
 * So a replaced book is never shown stale, and an unchanged one never travels
 * twice.
 *
 * Only the most recently opened books are kept (MAX_BYTES in total). Anything
 * going wrong with the database falls back to a plain download.
 *
 * IndexedDB, not the Cache API: the app is also served over plain http on a
 * private address, where the Cache API does not exist.
 */

const DB_NAME = "reader-books";
const STORE = "files";
/** Total size of kept books; the least recently opened go first. */
export const MAX_BYTES = 1_500_000_000;

interface StoredBook {
  url: string;
  etag: string;
  blob: Blob;
  size: number;
  usedAt: number;
}

export interface LoadedBook {
  bytes: Uint8Array;
  /** True when the kept copy was used and nothing was downloaded. */
  fromStore: boolean;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: "url" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB failed to open"));
    req.onblocked = () => reject(new Error("IndexedDB is blocked"));
  });
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

async function readStored(db: IDBDatabase, url: string): Promise<StoredBook | null> {
  const got = await request(db.transaction(STORE).objectStore(STORE).get(url));
  return (got as StoredBook | undefined) ?? null;
}

/** Decide which kept books go so the total stays within `maxBytes`: newest first. */
export function pickEvictions(
  entries: { url: string; size: number; usedAt: number }[],
  maxBytes: number,
): string[] {
  const newestFirst = [...entries].sort((a, b) => b.usedAt - a.usedAt);
  const out: string[] = [];
  let total = 0;
  for (const e of newestFirst) {
    total += e.size;
    // The newest book always stays, even if it alone is over the limit.
    if (total > maxBytes && e !== newestFirst[0]) out.push(e.url);
  }
  return out;
}

async function writeStored(db: IDBDatabase, entry: StoredBook): Promise<void> {
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  store.put(entry);
  const all = (await request(store.getAll())) as StoredBook[];
  for (const url of pickEvictions(all, MAX_BYTES)) store.delete(url);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted"));
  });
}

/**
 * The bytes of the book at `url`: from the browser's kept copy when the server
 * says it is unchanged, downloaded (and kept) otherwise.
 */
export async function loadBook(
  url: string,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<LoadedBook> {
  let db: IDBDatabase | null = null;
  let stored: StoredBook | null = null;
  try {
    db = await openDb();
    stored = await readStored(db, url);
  } catch {
    db = null; // no database (private window, blocked storage): plain download
  }

  // "no-store": this copy is ours to keep; the browser's own cache stays out
  // of it, and a 304 reaches us instead of being answered behind our back.
  const res = await fetchImpl(url, {
    cache: "no-store",
    headers: stored ? { "If-None-Match": stored.etag } : {},
  });

  if (res.status === 304 && stored) {
    const bytes = new Uint8Array(await stored.blob.arrayBuffer());
    if (db) void writeStored(db, { ...stored, usedAt: Date.now() }).catch(() => {});
    return { bytes, fromStore: true };
  }
  if (!res.ok) throw new Error(`Could not load the book (${res.status})`);

  const blob = await res.blob();
  const etag = res.headers.get("ETag");
  if (db && etag) {
    // Keep it for next time; a full disk or a refused write only costs the
    // next open a download.
    void writeStored(db, { url, etag, blob, size: blob.size, usedAt: Date.now() }).catch(() => {});
  }
  return { bytes: new Uint8Array(await blob.arrayBuffer()), fromStore: false };
}
