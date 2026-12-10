
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { requireSupabase } from "../database/supabase";
import { mediaProvider } from "../services/media-provider";
import {
  getWhatsAppStatus,
  sendDownloadedDocument,
  startWhatsApp,
  stopWhatsApp
} from "../bot/connection";

const MAX_BYTES = 1_500 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 90_000;
const MAX_DOWNLOAD_MS = 30 * 60_000;
const RUNNER_ID = process.env.GITHUB_RUN_ID || `local-${process.pid}`;

type Job = {
  job_id: string;
  title: string;
  movie_url: string;
  resolver_url: string;
  quality: string;
  wa_jid: string;
  status: string;
};

function safeFileBase(value: string): string {
  const cleaned = value
    .normalize("NFKC")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);

  return cleaned || "JARVIS-Media";
}

function validateMediaUrl(value: string): URL {
  const url = new URL(value);
  const hostname = url.hostname.toLowerCase();

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !hostname.endsWith(".r2.cloudflarestorage.com")
  ) {
    throw new Error(
      "The media resolver returned a URL outside the approved HTTPS storage host."
    );
  }

  return url;
}

async function fetchMedia(
  urlValue: string,
  outputPath: string,
  onProgress: (received: number, total: number) => void
): Promise<{ size: number; mimeType: string }> {
  let url = validateMediaUrl(urlValue);

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Media download timed out.")),
    MAX_DOWNLOAD_MS
  );

  try {
    let response: Response | null = null;

    for (let redirect = 0; redirect <= 3; redirect += 1) {
      response = await fetch(url, {
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "JARVIS-Authorized-Media-Worker/1.0"
        }
      });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");

        if (!location || redirect === 3) {
          throw new Error(
            "Media host returned an invalid or excessive redirect chain."
          );
        }

        url = validateMediaUrl(new URL(location, url).toString());
        continue;
      }

      break;
    }

    if (!response || !response.ok || !response.body) {
      throw new Error(
        `Media download failed (${response?.status || "no response"}).`
      );
    }

    const declared = Number(
      response.headers.get("content-length") || 0
    );

    if (declared > MAX_BYTES) {
      throw new Error(
        "Media file exceeds the 1.5 GB runner delivery limit."
      );
    }

    let received = 0;
    let lastProgressAt = 0;

    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;

        if (received > MAX_BYTES) {
          callback(
            new Error("Media file exceeded the 1.5 GB download limit.")
          );
          return;
        }

        if (Date.now() - lastProgressAt > 4_000) {
          lastProgressAt = Date.now();
          onProgress(received, declared);
        }

        callback(null, chunk);
      }
    });

    await pipeline(
      Readable.fromWeb(response.body as never),
      limiter,
      createWriteStream(outputPath, {
        flags: "wx",
        mode: 0o600
      })
    );

    if (received <= 0) {
      throw new Error("The resolved media file was empty.");
    }

    return {
      size: received,
      mimeType: (
        response.headers.get("content-type") || "video/mp4"
      ).split(";")[0].slice(0, 120)
    };
  } finally {
    clearTimeout(timer);
  }
}

async function updateJob(
  jobId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const db = requireSupabase();
  const now = new Date().toISOString();

  const { error: jobError } = await db
    .from("download_jobs")
    .update({
      ...patch,
      updated_at: now
    })
    .eq("job_id", jobId);

  if (jobError) {
    throw new Error(
      `Could not update job progress: ${jobError.message}`
    );
  }

  const { data: control, error: controlError } = await db
    .from("jarvis_worker_control")
    .update({
      updated_at: now
    })
    .eq("id", 1)
    .eq("active_job_id", jobId)
    .select("id")
    .maybeSingle();

  if (controlError) {
    throw new Error(
      `Could not update worker heartbeat: ${controlError.message}`
    );
  }

  if (!control) {
    throw new Error(
      "This delivery worker no longer owns the active WhatsApp session lease."
    );
  }
}

async function waitForWhatsApp(): Promise<void> {
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const status = getWhatsAppStatus();

    if (status.connected) return;

    if (status.state === "logged_out") {
      throw new Error(
        "WhatsApp session is logged out. Pair the account again from the website."
      );
    }

    await new Promise(resolve => setTimeout(resolve, 1_000));
  }

  throw new Error(
    "WhatsApp did not connect before the worker timeout. Pair the account again if needed."
  );
}

async function dispatchNext(jobId: string | null): Promise<void> {
  let nextId = jobId;

  while (nextId) {
    const token = process.env.GITHUB_TOKEN;
    const repository = process.env.GITHUB_REPOSITORY;
    const workflow =
      process.env.DELIVERY_WORKFLOW_FILE || "deliver.yml";
    const branch = process.env.GITHUB_REF_NAME || "main";

    if (!token || !repository) {
      const reason =
        "Worker could not dispatch the next queued job: GitHub token or repository context missing.";

      await requireSupabase()
        .from("download_jobs")
        .update({
          status: "failed",
          error_message: reason,
          progress_message: "Queue dispatch failed",
          completed_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
        .eq("job_id", nextId);

      const { data, error } = await requireSupabase().rpc(
        "jarvis_release_and_claim_next",
        {
          p_job_id: nextId,
          p_status: "failed",
          p_error: reason
        }
      );

      if (error) {
        throw new Error(
          `Could not release failed queued job: ${error.message}`
        );
      }

      nextId = typeof data === "string" ? data : null;
      continue;
    }

    let reason = "";

    try {
      const response = await fetch(
        `https://api.github.com/repos/${repository}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
            "User-Agent": "JARVIS-Worker"
          },
          body: JSON.stringify({
            ref: branch,
            inputs: {
              job_id: nextId
            }
          }),
          signal: AbortSignal.timeout(15_000)
        }
      );

      if (response.status === 204) return;

      reason =
        `Could not dispatch the next job (${response.status}): ` +
        (await response.text()).slice(0, 300);
    } catch (error) {
      reason =
        "Could not contact GitHub to dispatch the next job: " +
        (error instanceof Error ? error.message : "network error");
    }

    const { data, error } = await requireSupabase().rpc(
      "jarvis_release_and_claim_next",
      {
        p_job_id: nextId,
        p_status: "failed",
        p_error: reason
      }
    );

    if (error) {
      throw new Error(
        `${reason}; queue release failed: ${error.message}`
      );
    }

    nextId = typeof data === "string" ? data : null;
  }
}

export async function runDelivery(jobId: string): Promise<void> {
  const db = requireSupabase();

  const {
    data: job,
    error: readError
  } = await db
    .from("download_jobs")
    .select(
      "job_id,title,movie_url,resolver_url,quality,wa_jid,status"
    )
    .eq("job_id", jobId)
    .maybeSingle();

  if (readError) {
    throw new Error(readError.message);
  }

  if (!job) {
    throw new Error(`Job ${jobId} was not found.`);
  }

  const typedJob = job as Job;

  const {
    data: control,
    error: lockError
  } = await db
    .from("jarvis_worker_control")
    .select("active_job_id,active_mode")
    .eq("id", 1)
    .single();

  if (lockError) {
    throw new Error(lockError.message);
  }

  if (
    control.active_job_id !== jobId ||
    control.active_mode !== "delivery" ||
    typedJob.status !== "dispatching"
  ) {
    console.info(
      `[Worker] Duplicate or stale run ignored for job ${jobId}.`
    );
    return;
  }

  let terminalStatus: "completed" | "failed" = "failed";
  let failure: string | null = null;
  let nextJobId: string | null = null;
  let tempDirectory = "";

  let progressUpdates = Promise.resolve();

  try {
    await updateJob(jobId, {
      status: "running",
      runner_id: RUNNER_ID,
      started_at: new Date().toISOString(),
      progress: 3,
      progress_message: "Preparing authorized media delivery"
    });

    const resolved = await mediaProvider.resolveDownloadLink(
      typedJob.movie_url,
      typedJob.resolver_url,
      typedJob.quality
    );

    const direct = resolved[0]?.url;

    if (!direct) {
      throw new Error(
        "The approved media provider did not return a direct file for the selected quality."
      );
    }

    tempDirectory = await mkdtemp(
      path.join(tmpdir(), "jarvis-delivery-")
    );

    const fileName =
      `${safeFileBase(typedJob.title)}-${typedJob.quality}.mp4`;

    const filePath = path.join(tempDirectory, fileName);

    await updateJob(jobId, {
      progress: 12,
      progress_message: "Downloading selected authorized media"
    });

    const downloaded = await fetchMedia(
      direct,
      filePath,
      (received, total) => {
        const mb = Math.round(received / (1024 * 1024));

        const percent =
          total > 0
            ? Math.min(
                65,
                12 + Math.floor((received / total) * 53)
              )
            : 12;

        const message =
          total > 0
            ? `Downloading media · ${Math.round((received / total) * 100)}%`
            : `Downloading media · ${mb} MB received`;

        progressUpdates = progressUpdates.then(() =>
          updateJob(jobId, {
            progress: percent,
            progress_message: message
          })
        );
      }
    );

    await progressUpdates;

    const fileStat = await stat(filePath);

    if (fileStat.size !== downloaded.size) {
      throw new Error("Downloaded file verification failed.");
    }

    await updateJob(jobId, {
      progress: 68,
      progress_message: "Connecting to the paired WhatsApp account"
    });

    await startWhatsApp();
    await waitForWhatsApp();

    await updateJob(jobId, {
      progress: 82,
      progress_message: "Sending authorized media to the selected destination"
    });

    await sendDownloadedDocument(
      typedJob.wa_jid,
      filePath,
      fileName,
      downloaded.mimeType,
      `${typedJob.title} · ${typedJob.quality}`
    );

    await updateJob(jobId, {
      progress: 96,
      progress_message: "WhatsApp accepted the media message"
    });

    terminalStatus = "completed";
  } catch (error) {
    failure =
      error instanceof Error
        ? error.message
        : "Unknown worker error";

    await updateJob(jobId, {
      error_message: failure,
      progress_message: "Delivery failed"
    }).catch(() => undefined);

    throw error;
  } finally {
    try {
      await stopWhatsApp();
    } catch (error) {
      terminalStatus = "failed";

      failure =
        error instanceof Error
          ? error.message
          : "WhatsApp session could not be fully saved.";

      await updateJob(jobId, {
        error_message: failure,
        progress_message:
          "Delivery stopped because session persistence could not be confirmed"
      }).catch(() => undefined);
    }

    if (tempDirectory) {
      await rm(tempDirectory, {
        recursive: true,
        force: true
      }).catch(error => {
        console.error(
          "[Worker] Temp cleanup failed:",
          error
        );
      });
    }

    const {
      data,
      error
    } = await db.rpc(
      "jarvis_release_and_claim_next",
      {
        p_job_id: jobId,
        p_status: terminalStatus,
        p_error: failure
      }
    );

    if (error) {
      console.error(
        "[Worker] Could not release queue lease:",
        error.message
      );
    } else {
      nextJobId = typeof data === "string" ? data : null;
    }

    await dispatchNext(nextJobId);
  }
}

const jobId = process.argv[2] || process.env.JOB_ID;

if (!jobId || !/^[0-9a-f-]{36}$/i.test(jobId)) {
  console.error(
    "Usage: node dist/worker/deliver.js <job-uuid>"
  );
  process.exitCode = 2;
} else {
  runDelivery(jobId).catch(error => {
    console.error(
      "[Worker] Delivery failed:",
      error instanceof Error
        ? error.stack || error.message
        : error
    );

    process.exitCode = 1;
  });
}
