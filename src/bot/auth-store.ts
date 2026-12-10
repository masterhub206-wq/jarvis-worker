
import type {
  AuthenticationCreds,
  AuthenticationState,
  SignalDataSet,
  SignalDataTypeMap,
  SignalKeyStore,
} from "@whiskeysockets/baileys";

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";

import { env } from "../config/env";
import { supabase } from "../database/supabase";

const TABLE = "jarvis_auth_state";

type EncryptedRecord = {
  ciphertext: string;
  iv: string;
  auth_tag: string;
};

type AuthRecord = EncryptedRecord & {
  session_id: string;
  record_type: "creds" | "key";
  key_type: string;
  key_id: string;
  updated_at: string;
};

type PendingKeyWrite = {
  type: keyof SignalDataTypeMap;
  upserts: AuthRecord[];
  deletions: string[];
};

type BaileysRuntime = Pick<
  typeof import("@whiskeysockets/baileys"),
  "BufferJSON" | "initAuthCreds" | "proto"
>;

let baileysRuntime: BaileysRuntime | null = null;

// Serialize all writes to prevent concurrent stale updates.
let authWriteQueue: Promise<void> = Promise.resolve();
let lastAuthWriteError: Error | null = null;

const pendingAuthWrites = new Set<Promise<void>>();

function loadBaileysRuntime(): Promise<BaileysRuntime> {
  if (baileysRuntime) {
    return Promise.resolve(baileysRuntime);
  }

  return import("@whiskeysockets/baileys").then((module) => {
    baileysRuntime = {
      BufferJSON: module.BufferJSON,
      initAuthCreds: module.initAuthCreds,
      proto: module.proto,
    };

    return baileysRuntime;
  });
}

function getBaileysRuntime(): BaileysRuntime {
  if (!baileysRuntime) {
    throw new Error(
      "Baileys runtime has not been initialized. Call createAuthState() first."
    );
  }

  return baileysRuntime;
}

function enqueueAuthWrite(
  operation: () => Promise<void>
): Promise<void> {
  const next = authWriteQueue.then(operation);

  pendingAuthWrites.add(next);

  void next.then(
    () => {
      pendingAuthWrites.delete(next);
    },
    (error: unknown) => {
      lastAuthWriteError =
        error instanceof Error
          ? error
          : new Error("Unknown Supabase auth write failure.");

      pendingAuthWrites.delete(next);

      console.error(
        "[AuthStore] Queued write failed:",
        lastAuthWriteError.message
      );
    }
  );

  // Keep the queue usable after a failed write.
  authWriteQueue = next.catch(() => undefined);

  return next;
}

/**
 * Wait for all queued encrypted-session writes.
 * Throws if any write failed.
 */
export async function flushAuthWrites(): Promise<void> {
  while (pendingAuthWrites.size > 0) {
    await Promise.allSettled([...pendingAuthWrites]);
  }

  await authWriteQueue;

  if (lastAuthWriteError) {
    const error = lastAuthWriteError;
    lastAuthWriteError = null;

    throw new Error(
      `WhatsApp session persistence failed: ${error.message}`
    );
  }
}

function requireSupabaseStorage(): void {
  if (!supabase) {
    throw new Error(
      "Supabase is required for WhatsApp session storage."
    );
  }

  if (!env.sessionSecret) {
    throw new Error(
      "SESSION_SECRET is required for encrypted WhatsApp session storage."
    );
  }
}

function getEncryptionKey(): Buffer {
  const secret = env.sessionSecret;

  if (!secret) {
    throw new Error(
      "SESSION_SECRET is required for Supabase auth storage."
    );
  }

  let key: Buffer;

  if (/^[a-f0-9]{64}$/i.test(secret)) {
    key = Buffer.from(secret, "hex");
  } else {
    key = Buffer.from(secret, "base64");
  }

  if (key.length !== 32) {
    throw new Error(
      "SESSION_SECRET must be a 32-byte Base64 or 64-character hexadecimal key."
    );
  }

  return key;
}

function encryptValue(value: unknown): EncryptedRecord {
  const { BufferJSON } = getBaileysRuntime();

  const key = getEncryptionKey();
  const iv = randomBytes(12);

  const cipher = createCipheriv(
    "aes-256-gcm",
    key,
    iv
  );

  const plaintext = JSON.stringify(
    value,
    BufferJSON.replacer
  );

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);

  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    auth_tag: cipher.getAuthTag().toString("base64"),
  };
}

function decryptValue<T>(
  record: EncryptedRecord
): T {
  const { BufferJSON } = getBaileysRuntime();

  const key = getEncryptionKey();

  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(record.iv, "base64")
  );

  decipher.setAuthTag(
    Buffer.from(record.auth_tag, "base64")
  );

  const plaintext = Buffer.concat([
    decipher.update(
      Buffer.from(record.ciphertext, "base64")
    ),
    decipher.final(),
  ]).toString("utf8");

  return JSON.parse(
    plaintext,
    BufferJSON.reviver
  ) as T;
}

function requireSupabase() {
  if (!supabase) {
    throw new Error("Supabase is not configured.");
  }

  return supabase;
}

/**
 * Keep this value unchanged to access the existing
 * encrypted WhatsApp session.
 */
function sessionId(): string {
  return env.sessionId;
}

async function saveCredentialRecord(
  creds: AuthenticationCreds
): Promise<void> {
  // Capture an encrypted snapshot before queueing.
  const encrypted = encryptValue(creds);

  const record: AuthRecord = {
    session_id: sessionId(),
    record_type: "creds",
    key_type: "",
    key_id: "",
    ...encrypted,
    updated_at: new Date().toISOString(),
  };

  await enqueueAuthWrite(async () => {
    const { error } = await requireSupabase()
      .from(TABLE)
      .upsert(record, {
        onConflict:
          "session_id,record_type,key_type,key_id",
      });

    if (error) {
      throw new Error(
        `Could not save WhatsApp credentials: ${error.message}`
      );
    }
  });
}

export async function createAuthState(): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  requireSupabaseStorage();

  // Baileys 7 is ESM-only. Load its runtime APIs dynamically.
  const baileys = await loadBaileysRuntime();

  const db = requireSupabase();

  const { data: credentialRecord, error } = await db
    .from(TABLE)
    .select("ciphertext,iv,auth_tag")
    .eq("session_id", sessionId())
    .eq("record_type", "creds")
    .maybeSingle();

  if (error) {
    throw new Error(
      `Could not load WhatsApp credentials: ${error.message}`
    );
  }

  // Existing encrypted credentials are preserved.
  const creds = credentialRecord
    ? decryptValue<AuthenticationCreds>(credentialRecord)
    : baileys.initAuthCreds();

  const keys: SignalKeyStore = {
    async get<T extends keyof SignalDataTypeMap>(
      type: T,
      ids: string[]
    ): Promise<{
      [id: string]: SignalDataTypeMap[T];
    }> {
      if (ids.length === 0) {
        return {};
      }

      const { data, error } = await db
        .from(TABLE)
        .select("key_id,ciphertext,iv,auth_tag")
        .eq("session_id", sessionId())
        .eq("record_type", "key")
        .eq("key_type", String(type))
        .in("key_id", ids);

      if (error) {
        throw new Error(
          `Could not load WhatsApp keys: ${error.message}`
        );
      }

      const result: Record<string, unknown> = {};

      for (const record of data || []) {
        let value = decryptValue<unknown>(record);

        // This conversion is retained for compatibility with
        // Baileys' own auth-state serialization implementation.
        if (
          type === "app-state-sync-key" &&
          value
        ) {
          value =
            baileys.proto.Message.AppStateSyncKeyData.fromObject(
              value as object
            );
        }

        result[record.key_id] = value;
      }

      return result as {
        [id: string]: SignalDataTypeMap[T];
      };
    },

    async set(data: SignalDataSet): Promise<void> {
      const pending: PendingKeyWrite[] = [];

      // Capture encrypted snapshots before entering the queue.
      for (
        const type of Object.keys(data) as
          (keyof SignalDataTypeMap)[]
      ) {
        const entries = data[type];

        if (!entries) {
          continue;
        }

        const upserts: AuthRecord[] = [];
        const deletions: string[] = [];

        for (const [id, value] of Object.entries(entries)) {
          if (value === null || value === undefined) {
            deletions.push(id);
            continue;
          }

          upserts.push({
            session_id: sessionId(),
            record_type: "key",
            key_type: String(type),
            key_id: id,
            ...encryptValue(value),
            updated_at: new Date().toISOString(),
          });
        }

        pending.push({
          type,
          upserts,
          deletions,
        });
      }

      if (pending.length === 0) {
        return;
      }

      await enqueueAuthWrite(async () => {
        for (const item of pending) {
          if (item.deletions.length > 0) {
            const { error } = await db
              .from(TABLE)
              .delete()
              .eq("session_id", sessionId())
              .eq("record_type", "key")
              .eq("key_type", String(item.type))
              .in("key_id", item.deletions);

            if (error) {
              throw new Error(
                `Could not delete WhatsApp keys: ${error.message}`
              );
            }
          }

          if (item.upserts.length > 0) {
            const { error } = await db
              .from(TABLE)
              .upsert(item.upserts, {
                onConflict:
                  "session_id,record_type,key_type,key_id",
              });

            if (error) {
              throw new Error(
                `Could not save WhatsApp keys: ${error.message}`
              );
            }
          }
        }
      });
    },

    async clear(): Promise<void> {
      await enqueueAuthWrite(async () => {
        const { error } = await db
          .from(TABLE)
          .delete()
          .eq("session_id", sessionId())
          .eq("record_type", "key");

        if (error) {
          throw new Error(
            `Could not clear WhatsApp keys: ${error.message}`
          );
        }
      });
    },
  };

  return {
    state: {
      creds,
      keys,
    },

    saveCreds: async () => {
      await saveCredentialRecord(creds);
    },
  };
}

/**
 * This removes the entire stored session.
 * It should only be called after a confirmed logout
 * or an explicitly authorized fresh pairing reset.
 */
export async function clearStoredAuthState(): Promise<void> {
  requireSupabaseStorage();

  await enqueueAuthWrite(async () => {
    const { error } = await requireSupabase()
      .from(TABLE)
      .delete()
      .eq("session_id", sessionId());

    if (error) {
      throw new Error(
        `Could not clear stored WhatsApp session: ${error.message}`
      );
    }
  });
}
