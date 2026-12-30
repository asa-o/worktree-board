import assert from "node:assert/strict";
import { test } from "node:test";
import { initializeApp, deleteApp } from "firebase/app";
import { connectAuthEmulator, GoogleAuthProvider, initializeAuth, inMemoryPersistence,
  reauthenticateWithCredential, signInWithCredential, signInWithCustomToken, signOut } from "firebase/auth";
import { collection, connectFirestoreEmulator, disableNetwork, doc, enableNetwork,
  getDocFromCache, getDocFromServer, getFirestore, onSnapshot, setLogLevel, terminate } from "firebase/firestore";
import { checkHosts, auth as authUrl, firestore } from "../../../firebase/test/demo.ts";
import { demo } from "../../cloud-contract/environment.ts";
import { desktopLogin } from "./oauth.ts";

function client(name: string) {
  const app = initializeApp({ apiKey: "demo-only", projectId: demo, appId: "sample" }, name);
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  connectAuthEmulator(auth, authUrl, { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, "127.0.0.1", 18080);
  return { auth, db, async close() { await terminate(db); await deleteApp(app); } };
}

async function sample(path: string, value: string) {
  const response = await fetch(firestore + "/" + path, {
    method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer owner" },
    body: JSON.stringify({ fields: { value: { stringValue: value } } }),
  });
  assert.equal(response.status, 200);
}

test("T02 同梱 Node で閲覧と端末の認証を分離し、切断・再接続・切替後の拒否を確認する", { timeout: 35000 }, async t => {
  checkHosts();
  setLogLevel("silent");
  let viewer = client("viewer");
  const device = client("device");
  t.after(() => Promise.all([viewer.close(), device.close()]).then(() => {}));
  const credential = async (sub: string) => {
    const token = await desktopLogin("demo", async url => {
      const params = url.searchParams;
      await fetch(params.get("redirect_uri") + "?state=" + params.get("state") + "&code=demo");
    }, async () => JSON.stringify({ sub, email: sub + "@example.invalid", email_verified: true }),
    AbortSignal.timeout(5000));
    return GoogleAuthProvider.credential(token);
  };
  const { user } = await signInWithCredential(viewer.auth, await credential("first"));
  await reauthenticateWithCredential(user, await credential("first"));
  const pc = (await signInWithCustomToken(device.auth, JSON.stringify({ uid: "demo-device" }))).user;
  assert.notEqual(user.uid, pc.uid);
  const list = "sampleViewers/" + user.uid + "/places";
  const receipt = "sampleDevices/" + pc.uid + "/receipts/1";
  const denied = { code: "permission-denied" };
  await sample(list + "/1", "first");
  await sample(receipt, "received");
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<never>();
  const stop = onSnapshot(collection(viewer.db, list), snapshot => {
    if (snapshot.metadata.fromCache) return;
    const value = snapshot.docs[0]?.data().value;
    if (value === "first") first.resolve();
    if (value === "second") second.resolve();
  }, failure.reject);
  t.after(stop);
  await Promise.race([first.promise, failure.promise]);
  await assert.rejects(getDocFromServer(doc(device.db, list + "/1")), denied);
  await assert.rejects(getDocFromServer(doc(viewer.db, receipt)), denied);
  await disableNetwork(viewer.db);
  await sample(list + "/1", "second");
  assert.equal((await getDocFromServer(doc(device.db, receipt))).data()?.value, "received");
  await user.getIdToken(true);
  await enableNetwork(viewer.db);
  await Promise.race([second.promise, failure.promise]);
  stop();
  await signOut(viewer.auth);
  await assert.rejects(getDocFromServer(doc(viewer.db, list + "/1")), denied);
  // アカウントを替える前に閲覧用のメモリキャッシュも破棄。端末のアプリは残す。
  await viewer.close();
  viewer = client("viewer");
  const { user: other } = await signInWithCredential(viewer.auth, await credential("second"));
  assert.notEqual(user.uid, other.uid);
  await assert.rejects(getDocFromCache(doc(viewer.db, list + "/1")), { code: "unavailable" });
  await assert.rejects(getDocFromServer(doc(viewer.db, list + "/1")), denied);
  assert.equal((await getDocFromServer(doc(device.db, receipt))).data()?.value, "received");
});
