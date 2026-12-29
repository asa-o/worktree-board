// 共有本文は保存しない。前面・背面の同一 ID を一つの書き込みで判定する。
export async function first(id: string) {
  return new Promise<boolean>((resolve, reject) => {
    const open = indexedDB.open("board-seen", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("ids").createIndex("time", "time");
    open.onerror = () => reject();
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("ids", "readwrite");
      const store = tx.objectStore("ids");
      const now = Date.now();
      const old = store.index("time").openCursor(IDBKeyRange.upperBound(now - 86400000));
      old.onsuccess = () => {
        const cursor = old.result;
        if (cursor) { cursor.delete(); cursor.continue(); }
      };
      const exists = store.get(id);
      exists.onsuccess = () => { if (!exists.result) store.put({ time: now }, id); };
      tx.oncomplete = () => { db.close(); resolve(!exists.result); };
      tx.onabort = () => { db.close(); reject(); };
    };
  }).catch(() => true);
}
