import { createDecipheriv } from "node:crypto";
import { env } from "../config/env";
import { requireSupabase } from "../database/supabase";
import { getLatestQr, getWhatsAppStatus, requestWhatsAppPairingCode, startWhatsApp, stopWhatsApp } from "../bot/connection";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pairingId = process.argv[2] || process.env.PAIRING_ID || "";
const MAX_WAIT_MS = 8 * 60_000;

function decryptPhoneNumber(record: { phone_ciphertext?: string | null; phone_iv?: string | null; phone_auth_tag?: string | null }): string {
  if (!record.phone_ciphertext || !record.phone_iv || !record.phone_auth_tag) return "";
  const secret = env.sessionSecret;
  const key = /^[a-f0-9]{64}$/i.test(secret) ? Buffer.from(secret, "hex") : Buffer.from(secret, "base64");
  if (key.length !== 32) throw new Error("SESSION_SECRET must be a 32-byte Base64 or 64-character hexadecimal key.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(record.phone_iv, "base64"));
  decipher.setAuthTag(Buffer.from(record.phone_auth_tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(record.phone_ciphertext, "base64")), decipher.final()]).toString("utf8");
}

async function dispatchNext(jobId: string | null) {
  if (!jobId) return;
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  const workflow = process.env.DELIVERY_WORKFLOW_FILE || "deliver.yml";
  const branch = process.env.GITHUB_REF_NAME || "main";
  if (!token || !repository) throw new Error("GitHub workflow token or repository context is missing.");
  let failure = "";
  try {
    const response = await fetch(`https://api.github.com/repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", "User-Agent": "JARVIS-Pairing-Worker" },
      body: JSON.stringify({ ref: branch, inputs: { job_id: jobId } }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 204) return;
    failure = `Could not dispatch queued job ${jobId}: ${response.status} ${(await response.text()).slice(0, 300)}`;
  } catch (error) {
    failure = `Could not contact GitHub for queued job ${jobId}: ${error instanceof Error ? error.message : "network error"}`;
  }
  const { data, error } = await requireSupabase().rpc("jarvis_release_and_claim_next", { p_job_id: jobId, p_status: "failed", p_error: failure });
  if (error) throw new Error(`${failure}; queue release failed: ${error.message}`);
  const next = typeof data === "string" ? data : null;
  if (next) await dispatchNext(next);
}

async function runPairing() {
  if (!/^[0-9a-f-]{36}$/i.test(pairingId)) throw new Error("A valid pairing_id is required.");
  const db = requireSupabase();
  const { data: pairing, error: readError } = await db.from("jarvis_pairing_state").select("pairing_id,status,phone_ciphertext,phone_iv,phone_auth_tag").eq("id", 1).single();
  if (readError) throw new Error(readError.message);
  if (pairing.pairing_id !== pairingId) throw new Error("This pairing request has expired or been replaced.");

  let lease = false;
  let failure: string | null = null;
  let nextJobId: string | null = null;
  try {
    const deadline = Date.now() + 30 * 60_000;
    while (Date.now() < deadline) {
      const { data, error } = await db.rpc("jarvis_claim_pairing", { p_pairing_id: pairingId });
      if (error) throw new Error(`Could not acquire WhatsApp pairing lease: ${error.message}`);
      if (data === true) { lease = true; break; }
      await wait(3_000);
    }
    if (!lease) throw new Error("WhatsApp is busy with queued deliveries. Please retry pairing after the queue is empty.");

    await db.from("jarvis_pairing_state").update({ status: "starting", error_message: null, updated_at: new Date().toISOString() }).eq("id", 1).eq("pairing_id", pairingId);
    await startWhatsApp();

    const phoneNumber = decryptPhoneNumber(pairing);
    if (!getWhatsAppStatus().connected && phoneNumber) {
      const code = await requestWhatsAppPairingCode(phoneNumber);
      await db.from("jarvis_pairing_state").update({ status: "code", pairing_code: code, qr_data: null, updated_at: new Date().toISOString() }).eq("id", 1).eq("pairing_id", pairingId);
    }

    const pairingDeadline = Date.now() + MAX_WAIT_MS;
    let lastQr = "";
    let lastHeartbeat = 0;
    while (Date.now() < pairingDeadline) {
      if (Date.now() - lastHeartbeat > 25_000) {
        await db.from("jarvis_worker_control").update({ updated_at: new Date().toISOString() }).eq("id", 1).eq("active_pairing_id", pairingId);
        lastHeartbeat = Date.now();
      }
      const status = getWhatsAppStatus();
      if (status.connected) {
        await db.from("jarvis_pairing_state").update({ status: "connected", qr_data: null, pairing_code: null, account_jid: status.account, phone_number: null, phone_ciphertext: null, phone_iv: null, phone_auth_tag: null, error_message: null, updated_at: new Date().toISOString() }).eq("id", 1).eq("pairing_id", pairingId);
        return;
      }
      const qr = getLatestQr();
      if (!phoneNumber && !pairing.phone_number && qr && qr !== lastQr) {
        lastQr = qr;
        await db.from("jarvis_pairing_state").update({ status: "qr", qr_data: qr, updated_at: new Date().toISOString() }).eq("id", 1).eq("pairing_id", pairingId);
      }
      if (status.state === "logged_out") throw new Error("WhatsApp rejected the stored session. Start a fresh pairing request.");
      await wait(1_500);
    }
    throw new Error("Pairing timed out. Start a new QR or pairing-code request.");
  } catch (error) {
    failure = error instanceof Error ? error.message : "WhatsApp pairing failed.";
    await db.from("jarvis_pairing_state").update({ status: "failed", error_message: failure, qr_data: null, pairing_code: null, phone_number: null, phone_ciphertext: null, phone_iv: null, phone_auth_tag: null, updated_at: new Date().toISOString() }).eq("id", 1).eq("pairing_id", pairingId);
    throw error;
  } finally {
    let stopFailure: Error | null = null;
    try {
      await stopWhatsApp();
    } catch (error) {
      stopFailure = error instanceof Error ? error : new Error("WhatsApp session could not be fully saved.");
      failure = stopFailure.message;
      await db.from("jarvis_pairing_state").update({
        status: "failed",
        error_message: failure,
        qr_data: null,
        pairing_code: null,
        updated_at: new Date().toISOString()
      }).eq("id", 1).eq("pairing_id", pairingId);
    }

    if (lease) {
      const { data, error } = await db.rpc("jarvis_release_pairing_and_claim_next", { p_pairing_id: pairingId });
      if (error) console.error("[Pairing] Could not release session lease:", error.message);
      else nextJobId = typeof data === "string" ? data : null;
      if (nextJobId) await dispatchNext(nextJobId);
    }
    if (stopFailure) throw stopFailure;
  }
}

runPairing().catch((error) => {
  console.error("[Pairing] Failed:", error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
});
