import { requireSupabase } from "../database/supabase";
import { startWhatsApp, stopWhatsApp, getWhatsAppStatus, getChatSyncSocket, setChatSyncSink } from "../bot/connection";

const syncId = process.argv[2] || process.env.SYNC_ID || "";
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type RawChat = { id?: string; jid?: string; name?: string; subject?: string; notify?: string; verifiedName?: string; isCommunity?: boolean; [key:string]: unknown };
const records = new Map<string, { jid:string; display_name:string; chat_type:string; delivery_supported:boolean; support_reason:string|null; last_synced_at:string }>();

function classify(chat: RawChat) {
  const jid = String(chat.id || chat.jid || "");
  const stamp = new Date().toISOString();
  const name = String(chat.name || chat.subject || chat.verifiedName || chat.notify || jid).slice(0,160);
  if (jid.endsWith("@g.us")) {
    const community = chat.isCommunity === true;
    return { jid, display_name:name, chat_type:community ? "community" : "group", delivery_supported:true, support_reason:null, last_synced_at:stamp };
  }
  if (jid.endsWith("@s.whatsapp.net")) return { jid, display_name:name, chat_type:"private", delivery_supported:true, support_reason:null, last_synced_at:stamp };
  if (jid.endsWith("@lid")) return { jid, display_name:name, chat_type:"private", delivery_supported:false, support_reason:"LID recipient mapping is not confirmed for document delivery.", last_synced_at:stamp };
  if (jid.endsWith("@newsletter")) return { jid, display_name:name, chat_type:"channel", delivery_supported:false, support_reason:"Channel delivery is not supported by this worker.", last_synced_at:stamp };
  if (jid.endsWith("@broadcast")) return { jid, display_name:name, chat_type:"broadcast", delivery_supported:false, support_reason:"Broadcast-list delivery is not supported by this worker.", last_synced_at:stamp };
  return { jid, display_name:name, chat_type:"other", delivery_supported:false, support_reason:"Unsupported WhatsApp chat address.", last_synced_at:stamp };
}


async function dispatchQueuedDelivery(): Promise<void> {
  const db = requireSupabase();
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  const branch = process.env.GITHUB_REF_NAME || "main";
  if (!token || !repository) {
    console.warn("[ChatSync] Missing GitHub dispatch context; queued delivery remains queued.");
    return;
  }
  const { data, error } = await db.rpc("jarvis_claim_next_job");
  if (error) throw new Error(`Could not claim queued delivery after chat sync: ${error.message}`);
  let jobId = typeof data === "string" ? data : null;
  while (jobId) {
    const response = await fetch(`https://api.github.com/repos/${repository}/actions/workflows/deliver.yml/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "JARVIS-Chat-Sync"
      },
      body: JSON.stringify({ ref: branch, inputs: { job_id: jobId } }),
      signal: AbortSignal.timeout(15000)
    });
    if (response.status === 204) return;
    const reason = `Could not dispatch queued delivery (${response.status}): ${(await response.text()).slice(0,250)}`;
    const released = await db.rpc("jarvis_release_and_claim_next", {
      p_job_id: jobId, p_status: "failed", p_error: reason
    });
    if (released.error) throw new Error(`${reason}; queue release failed: ${released.error.message}`);
    jobId = typeof released.data === "string" ? released.data : null;
  }
}

async function run() {
  if (!/^[0-9a-f-]{36}$/i.test(syncId)) throw new Error("A valid sync_id UUID is required.");
  const db = requireSupabase();
  const { data: claimed, error: claimError } = await db.rpc("jarvis_claim_chat_sync", { p_sync_id:syncId });
  if (claimError) throw new Error(claimError.message);
  if (claimed !== true) throw new Error("WhatsApp is busy with another operation; retry chat refresh later.");
  let failure: string|null = null;
  try {
    setChatSyncSink((items: unknown[]) => {
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const chat = classify(item as RawChat);
        if (chat.jid && chat.jid.includes("@")) records.set(chat.jid, chat);
      }
    });
    await startWhatsApp();
    const deadline = Date.now()+90_000;
    while (Date.now()<deadline && !getWhatsAppStatus().connected) await wait(1000);
    if (!getWhatsAppStatus().connected) throw new Error("WhatsApp did not connect. Re-pair if the session has expired.");
    const sock = getChatSyncSocket();
    if (sock) {
      try {
        const groups = await sock.groupFetchAllParticipating();
        for (const [jid, meta] of Object.entries(groups)) {
          const chat = classify({ id:jid, subject:meta.subject, isCommunity:(meta as unknown as {isCommunity?:boolean}).isCommunity });
          records.set(jid, chat);
        }
      } catch (e) { console.warn("[ChatSync] Group metadata fetch was partial:", e instanceof Error ? e.message : "unknown"); }
    }
    // WhatsApp history sync events arrive asynchronously; this is a bounded
    // collection window, not a guarantee that every historical chat is exposed.
    await wait(20_000);
    const values = [...records.values()];
    if (values.length) {
      const { error } = await db.from("jarvis_chat_directory").upsert(values, { onConflict:"jid" });
      if (error) throw new Error(error.message);
    }
    const { error: cleanupError } = await db.from("jarvis_chat_directory")
      .delete().lt("last_synced_at", new Date(Date.now()-90*24*60*60*1000).toISOString());
    if (cleanupError) console.warn("[ChatSync] Old record cleanup skipped:", cleanupError.message);
    console.log(`[ChatSync] Stored ${values.length} discovered chats.`);
  } catch (e) {
    failure = e instanceof Error ? e.message : "Chat sync failed.";
    throw e;
  } finally {
    setChatSyncSink(null);
    await stopWhatsApp();
    const { error } = await db.rpc("jarvis_release_chat_sync", {
      p_sync_id:syncId, p_status:failure?"failed":"completed",
      p_count:records.size, p_error:failure
    });
    if (error) {
      console.error("[ChatSync] Could not release sync lease:", error.message);
    } else {
      await dispatchQueuedDelivery();
    }
  }
}

run().catch(e => { console.error("[ChatSync] Failed:", e instanceof Error ? e.stack || e.message : e); process.exitCode=1; });
