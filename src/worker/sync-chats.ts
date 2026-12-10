
import { requireSupabase } from "../database/supabase";

import {
  startWhatsApp,
  stopWhatsApp,
  getWhatsAppStatus,
  getChatSyncSocket,
  setChatSyncSink,
} from "../bot/connection";

const syncId = process.argv[2] || process.env.SYNC_ID || "";

const wait = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

type RawChat = {
  id?: string;
  jid?: string;
  name?: string;
  subject?: string;
  notify?: string;
  verifiedName?: string;
  isCommunity?: boolean;
};

type DirectoryRecord = {
  jid: string;
  display_name: string;
  chat_type: string;
  delivery_supported: boolean;
  support_reason: string | null;
  last_synced_at: string;
};

const records = new Map<string, DirectoryRecord>();

function classify(chat: RawChat): DirectoryRecord {
  const jid = String(chat.id || chat.jid || "").trim();

  const stamp = new Date().toISOString();

  const name = String(
    chat.name ||
      chat.subject ||
      chat.verifiedName ||
      chat.notify ||
      jid,
  ).slice(0, 160);

  if (jid.endsWith("@g.us")) {
    const community = chat.isCommunity === true;

    return {
      jid,
      display_name: name,
      chat_type: community ? "community" : "group",
      delivery_supported: true,
      support_reason: null,
      last_synced_at: stamp,
    };
  }

  if (jid.endsWith("@s.whatsapp.net")) {
    return {
      jid,
      display_name: name,
      chat_type: "private",
      delivery_supported: true,
      support_reason: null,
      last_synced_at: stamp,
    };
  }

  if (jid.endsWith("@lid")) {
    return {
      jid,
      display_name: name,
      chat_type: "private",
      delivery_supported: false,
      support_reason:
        "LID recipient mapping is not confirmed for document delivery.",
      last_synced_at: stamp,
    };
  }

  if (jid.endsWith("@newsletter")) {
    return {
      jid,
      display_name: name,
      chat_type: "channel",
      delivery_supported: false,
      support_reason:
        "Channel delivery is not supported by this worker.",
      last_synced_at: stamp,
    };
  }

  if (jid.endsWith("@broadcast")) {
    return {
      jid,
      display_name: name,
      chat_type: "broadcast",
      delivery_supported: false,
      support_reason:
        "Broadcast-list delivery is not supported by this worker.",
      last_synced_at: stamp,
    };
  }

  return {
    jid,
    display_name: name,
    chat_type: "other",
    delivery_supported: false,
    support_reason: "Unsupported WhatsApp chat address.",
    last_synced_at: stamp,
  };
}

function collectRecords(items: unknown[]): void {
  for (const item of items) {
    if (!item || typeof item !== "object") continue;

    const record = classify(item as RawChat);

    if (
      record.jid &&
      record.jid.includes("@") &&
      record.jid.length <= 200
    ) {
      records.set(record.jid, record);
    }
  }
}

async function dispatchQueuedDelivery(): Promise<void> {
  const db = requireSupabase();

  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  const branch = process.env.GITHUB_REF_NAME || "main";

  if (!token || !repository) {
    console.warn(
      "[ChatSync] Missing GitHub dispatch context; queued delivery remains queued.",
    );
    return;
  }

  const { data, error } = await db.rpc("jarvis_claim_next_job");

  if (error) {
    throw new Error(
      `Could not claim queued delivery: ${error.message}`,
    );
  }

  let jobId = typeof data === "string" ? data : null;

  while (jobId) {
    const response = await fetch(
      `https://api.github.com/repos/${repository}/actions/workflows/deliver.yml/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "JARVIS-Chat-Sync",
        },
        body: JSON.stringify({
          ref: branch,
          inputs: {
            job_id: jobId,
          },
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );

    if (response.status === 204) {
      console.log(
        `[ChatSync] Queued delivery dispatched: ${jobId}`,
      );
      return;
    }

    const reason =
      `Could not dispatch queued delivery (${response.status}): ` +
      (await response.text()).slice(0, 250);

    const released = await db.rpc(
      "jarvis_release_and_claim_next",
      {
        p_job_id: jobId,
        p_status: "failed",
        p_error: reason,
      },
    );

    if (released.error) {
      throw new Error(
        `${reason}; queue release failed: ${released.error.message}`,
      );
    }

    jobId =
      typeof released.data === "string"
        ? released.data
        : null;
  }
}

async function run(): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(syncId)) {
    throw new Error("A valid sync_id UUID is required.");
  }

  const db = requireSupabase();

  const { data: claimed, error: claimError } = await db.rpc(
    "jarvis_claim_chat_sync",
    {
      p_sync_id: syncId,
    },
  );

  if (claimError) {
    throw new Error(claimError.message);
  }

  if (claimed !== true) {
    throw new Error(
      "WhatsApp is busy with another operation; retry chat refresh later.",
    );
  }

  let failure: string | null = null;
  let leaseReleased = false;

  try {
    setChatSyncSink(collectRecords);

    await startWhatsApp();

    const deadline = Date.now() + 90_000;

    while (
      Date.now() < deadline &&
      !getWhatsAppStatus().connected
    ) {
      await wait(1_000);
    }

    if (!getWhatsAppStatus().connected) {
      throw new Error(
        "WhatsApp did not connect. Check the saved session before retrying.",
      );
    }

    const socket = getChatSyncSocket();

    if (socket) {
      try {
        const groups = await socket.groupFetchAllParticipating();

        for (const [jid, meta] of Object.entries(groups)) {
          const chat = classify({
            id: jid,
            subject: meta.subject,
            isCommunity: (
              meta as unknown as {
                isCommunity?: boolean;
              }
            ).isCommunity,
          });

          records.set(jid, chat);
        }
      } catch (error) {
        console.warn(
          "[ChatSync] Group metadata fetch was partial:",
          error instanceof Error ? error.message : "Unknown error",
        );
      }
    }

    // Bounded collection window; not a guarantee of complete history.
    await wait(20_000);

    const values = [...records.values()];

    if (values.length > 0) {
      const { error } = await db
        .from("jarvis_chat_directory")
        .upsert(values, {
          onConflict: "jid",
        });

      if (error) {
        throw new Error(
          `Could not save chat directory: ${error.message}`,
        );
      }
    }

    const cleanupDate = new Date(
      Date.now() - 90 * 24 * 60 * 60 * 1000,
    ).toISOString();

    const { error: cleanupError } = await db
      .from("jarvis_chat_directory")
      .delete()
      .lt("last_synced_at", cleanupDate);

    if (cleanupError) {
      console.warn(
        "[ChatSync] Old record cleanup skipped:",
        cleanupError.message,
      );
    }

    console.log(
      `[ChatSync] Stored ${values.length} discovered chats.`,
    );
  } catch (error) {
    failure =
      error instanceof Error
        ? error.message
        : "Chat sync failed.";

    throw error;
  } finally {
    setChatSyncSink(null);

    // Stop the WhatsApp socket before releasing the lease.
    try {
      await stopWhatsApp();
    } catch (error) {
      failure =
        failure ||
        (error instanceof Error
          ? error.message
          : "WhatsApp shutdown failed.");

      console.error(
        "[ChatSync] WhatsApp shutdown failed:",
        failure,
      );
    }

    const { error: releaseError } = await db.rpc(
      "jarvis_release_chat_sync",
      {
        p_sync_id: syncId,
        p_status: failure ? "failed" : "completed",
        p_count: records.size,
        p_error: failure,
      },
    );

    if (releaseError) {
      console.error(
        "[ChatSync] Could not release sync lease:",
        releaseError.message,
      );
    } else {
      leaseReleased = true;
    }

    // Never dispatch delivery after a failed sync or failed shutdown.
    if (failure === null && leaseReleased) {
      await dispatchQueuedDelivery();
    }
  }
}

run().catch((error) => {
  console.error(
    "[ChatSync] Failed:",
    error instanceof Error
      ? error.stack || error.message
      : error,
  );

  process.exitCode = 1;
});
