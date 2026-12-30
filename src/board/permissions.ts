import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { portNumber, publicKey, randomId } from "../cloud-contract/browser.ts";
import { dpapi, hash, identity } from "../cloud/credentials.ts";
import { databasePath } from "../git/storage.ts";

export const permitLimit = 12;
const permit = z.strictObject({ id: randomId, client: publicKey });
const schema = z.strictObject({
  version: z.literal(1), scope: z.string(), port: portNumber, privateKey: z.string(), permits: z.array(permit).max(permitLimit),
});
export type Permit = z.infer<typeof permit>;
export interface PermissionStore {
  key: KeyObject;
  permits: Permit[];
  port: number;
  save: (port: number, permits: Permit[]) => void;
}

// DB、Windows ユーザー、配備先のいずれかが違えば別の許可領域を使う。
export function permissionStore(file: string, site: string, root = process.env.LOCALAPPDATA): PermissionStore {
  if (!root || file === ":memory:") throw new Error();
  const scope = hash(JSON.stringify([identity(file), site]));
  const path = databasePath(join(root, "WorktreeBoard/desktop/browsers", scope + ".dpapi"), [], false);
  const data = existsSync(path) ? schema.parse(JSON.parse(dpapi(readFileSync(path), false).toString())) : undefined;
  if (data && data.scope !== scope) throw new Error();
  const key = data ? createPrivateKey({ key: Buffer.from(data.privateKey, "base64"), format: "der", type: "pkcs8" }) :
    generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
  if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error();
  return {
    key, permits: data?.permits ?? [], port: data?.port ?? 0,
    save(port, permits) {
      const privateKey = key.export({ format: "der", type: "pkcs8" }).toString("base64");
      const bytes = dpapi(Buffer.from(JSON.stringify(schema.parse({ version: 1, scope, port, privateKey, permits }))), true);
      const temp = path + "." + randomUUID();
      writeFileSync(temp, bytes, { flag: "wx", flush: true });
      renameSync(temp, path);
    },
  };
}

export function serializeKey(key: KeyObject) {
  return createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64url");
}
