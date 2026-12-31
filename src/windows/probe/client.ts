import { initializeApp, deleteApp } from "firebase/app";
import { connectAuthEmulator, initializeAuth, inMemoryPersistence } from "firebase/auth";
import { connectFirestoreEmulator, getFirestore, terminate } from "firebase/firestore";
import { checkHosts, auth as authUrl } from "../../../firebase/test/demo.ts";
import { demo } from "../../cloud-contract/environment.ts";

export function client(name: string) {
  checkHosts();
  const app = initializeApp({ apiKey: "demo-only", projectId: demo, appId: "sample" }, name);
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  connectAuthEmulator(auth, authUrl, { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, "127.0.0.1", 18080);
  return { auth, db, async close() { await terminate(db); await deleteApp(app); } };
}
