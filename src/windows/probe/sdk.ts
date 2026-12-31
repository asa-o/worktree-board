import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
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

async function writeSample(path: string, fields: object) {
  const response = await fetch(firestore + "/" + path, {
    method: "PATCH", headers: { "Content-Type": "application/json", Authorization: "Bearer owner" },
    body: JSON.stringify({ fields }),
  });
  assert.equal(response.status, 200);
}

function sample(path: string, value: string) {
  return writeSample(path, { value: { stringValue: value } });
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

test("T02 通信停止中の閲覧失効と期限切れを再接続時に検出し、端末用の受領接続を維持する", { timeout: 35000 }, async t => {
  checkHosts();
  setLogLevel("silent");
  let viewer = client("restricted");
  const device = client("isolated-device");
  t.after(() => Promise.all([viewer.close(), device.close()]).then(() => {}));
  const credential = GoogleAuthProvider.credential(JSON.stringify({
    sub: "temporary", email: "temporary@example.invalid", email_verified: true,
  }));
  const { user } = await signInWithCredential(viewer.auth, credential);
  const { user: pc } = await signInWithCustomToken(device.auth, JSON.stringify({ uid: "other-device" }));
  const path = "sampleRestricted/" + user.uid + "/places/1";
  const receipt = "sampleDevices/" + pc.uid + "/receipts/1";
  const access = (enabled: boolean, offset: number) => writeSample("sampleAccess/" + user.uid, {
    enabled: { booleanValue: enabled }, until: { timestampValue: new Date(Date.now() + offset).toISOString() },
  });
  const denied = { code: "permission-denied" };
  const fetchPlace = () => getDocFromServer(doc(viewer.db, path));
  await sample(receipt, "受領");
  await sample(path, "前回");
  await access(true, -60000);
  await assert.rejects(fetchPlace(), denied);
  await access(true, 300000);
  await assert.rejects(getDocFromServer(doc(device.db, path)), denied);
  await assert.rejects(getDocFromServer(doc(viewer.db, "sampleAccess/" + user.uid)), denied);
  assert.equal((await fetchPlace()).data()?.value, "前回");
  await disableNetwork(viewer.db);
  await access(false, 300000);
  await sample(path, "失効後");
  // 切断中に購読を開始してもキャッシュには前回の値がある。サーバーの許可とは区別する。
  const cached = Promise.withResolvers<void>();
  const revoked = Promise.withResolvers<string>();
  const stop = onSnapshot(doc(viewer.db, path), snapshot => {
    if (snapshot.metadata.fromCache && snapshot.data()?.value === "前回") cached.resolve();
    else revoked.resolve("許可外の値を受信");
  }, error => revoked.resolve(error.code));
  t.after(stop);
  await Promise.race([cached.promise, revoked.promise.then(code => assert.fail(code))]);
  assert.equal((await getDocFromCache(doc(viewer.db, path))).data()?.value, "前回");
  assert.equal((await getDocFromServer(doc(device.db, receipt))).data()?.value, "受領");
  await enableNetwork(viewer.db);
  assert.equal(await revoked.promise, "permission-denied");
  stop();
  await user.getIdToken(true);
  await assert.rejects(fetchPlace(), denied);
  await viewer.close();
  viewer = client("restricted");
  await assert.rejects(getDocFromCache(doc(viewer.db, path)), { code: "unavailable" });
  assert.equal((await getDocFromServer(doc(device.db, receipt))).data()?.value, "受領");
});

test("T02 同梱 SDK のプロキシ接続を切断しても、同じ購読で更新を受け取る", { timeout: 35000 }, async t => {
  checkHosts();
  setLogLevel("silent");
  // 中継先はエミュレーターに固定。外部のプロキシや利用者の設定は使わない。
  const proxy = createServer((_req, res) => res.writeHead(403).end());
  const tunnels = new Set<Duplex>();
  let connections = 0;
  proxy.on("connect", (request, socket, head) => {
    if (request.url !== "127.0.0.1:18080") { socket.destroy(); return; }
    const emulator = connect(18080, "127.0.0.1", () => {
      connections++;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) emulator.write(head);
      socket.pipe(emulator).pipe(socket);
    });
    tunnels.add(socket);
    const close = () => {
      tunnels.delete(socket);
      socket.destroy();
      emulator.destroy();
    };
    socket.once("error", close).once("close", close);
    emulator.once("error", close).once("close", close);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const previous = process.env.grpc_proxy;
  process.env.grpc_proxy = "http://127.0.0.1:" + address.port;
  t.after(() => {
    if (previous === undefined) delete process.env.grpc_proxy;
    else process.env.grpc_proxy = previous;
    proxy.close();
    for (const socket of tunnels) socket.destroy();
  });
  const device = client("proxy");
  t.after(() => device.close());
  const { user } = await signInWithCustomToken(device.auth, JSON.stringify({ uid: "proxy-device" }));
  const receipt = "sampleDevices/" + user.uid + "/receipts/1";
  await sample(receipt, "送信中");
  const first = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<never>();
  const stop = onSnapshot(doc(device.db, receipt), snapshot => {
    if (snapshot.metadata.fromCache) return;
    if (snapshot.data()?.value === "送信中") first.resolve();
    if (snapshot.data()?.value === "確定") received.resolve();
  }, failure.reject);
  t.after(stop);
  await Promise.race([first.promise, failure.promise]);
  const before = connections;
  assert.ok(before > 0 && tunnels.size > 0);
  for (const socket of tunnels) socket.destroy();
  await sample(receipt, "確定");
  await Promise.race([received.promise, failure.promise]);
  assert.ok(connections > before);
});

test("T02 閲覧用トークンの期限後に更新を拒否されたら、端末用の資格を保ったまま閲覧を終了する",
  { timeout: 20000 }, async t => {
    checkHosts();
    setLogLevel("silent");
    const viewer = client("expires");
    const device = client("survives");
    t.after(() => Promise.all([viewer.close(), device.close()]).then(() => {}));
    const credential = GoogleAuthProvider.credential(JSON.stringify({
      sub: "expires", email: "expires@example.invalid", email_verified: true,
    }));
    const { user } = await signInWithCredential(viewer.auth, credential);
    const { user: pc } = await signInWithCustomToken(device.auth, JSON.stringify({ uid: "active-device" }));
    const token = await user.getIdTokenResult();
    // 無効化は起動した Auth Emulator の試験ユーザーだけ。OS や他のテストの時計に影響させない。
    const disabled = await fetch(authUrl + "/identitytoolkit.googleapis.com/v1/projects/" + demo + "/accounts:update", {
      method: "POST", headers: { authorization: "Bearer owner", "Content-Type": "application/json" },
      redirect: "error", body: JSON.stringify({ localId: user.uid, disableUser: true }),
    });
    assert.equal(disabled.status, 200);
    assert.equal(viewer.auth.currentUser?.uid, user.uid);
    const expired = Date.parse(token.expirationTime) + 1000;
    assert.ok(expired > Date.now());
    t.mock.timers.enable({ apis: ["Date"], now: expired });
    try {
      await assert.rejects(user.getIdToken(), { code: "auth/user-disabled" });
      assert.equal(viewer.auth.currentUser, null);
    } finally { t.mock.timers.reset(); }
    assert.equal(device.auth.currentUser?.uid, pc.uid);
    assert.ok(await pc.getIdToken(true));
  });
