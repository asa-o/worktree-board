import { portNumber, publicKey, randomId } from "../cloud-contract/browser.ts";

export interface BrowserPermit {
  port: number;
  id: string;
  computer: string;
  client: string;
  key: CryptoKey;
}

// アカウントは IndexedDB の索引としてのみ使用。DB を開いたままにしない。
function transaction<T>(write: boolean, operation: (store: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open("board.browser", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("permits");
    open.onerror = open.onblocked = () => reject(new Error());
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction("permits", write ? "readwrite" : "readonly");
        const request = operation(tx.objectStore("permits"));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(new Error());
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}
export async function stored(uid: string): Promise<BrowserPermit | undefined> {
  const record = await transaction(false, s => s.get(uid)) as BrowserPermit | undefined;
  if (!record) return;
  if (!(record.key instanceof CryptoKey) || record.key.extractable || record.key.type !== "private") throw new Error();
  return { id: randomId.parse(record.id), computer: publicKey.parse(record.computer), client: publicKey.parse(record.client),
    port: portNumber.parse(record.port), key: record.key };
}
export const savePermit = (uid: string, record: BrowserPermit) => transaction(true, s => s.put(record, uid));
export const removePermit = (uid: string) => transaction(true, s => s.delete(uid));

const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("board.browser.end") : undefined;
const listeners = new Set<(uid: string) => void>();
function notify(uid: string) { for (const listener of listeners) listener(uid); }
if (channel) channel.onmessage = event => { if (typeof event.data === "string") notify(event.data); };
export function endAccess(uid: string) {
  notify(uid);
  channel?.postMessage(uid);
}
export function onEnd(listener: (uid: string) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
