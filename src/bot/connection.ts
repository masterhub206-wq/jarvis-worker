
import type { WASocket } from "@whiskeysockets/baileys";

import pino from "pino";
import { stat } from "node:fs/promises";

import { safeSendMessage, safeSendText } from "./safety";

import {
  createAuthState,
  clearStoredAuthState,
  flushAuthWrites,
} from "./auth-store";

type BaileysRuntime = Pick<
  typeof import("@whiskeysockets/baileys"),
  | "default"
  | "Browsers"
  | "DisconnectReason"
  | "makeCacheableSignalKeyStore"
  | "fetchLatestWaWebVersion"
>;

let baileysRuntime: BaileysRuntime | null = null;

function loadBaileysRuntime(): Promise<BaileysRuntime> {
  if (baileysRuntime) {
    return Promise.resolve(baileysRuntime);
  }

  return import("@whiskeysockets/baileys").then((module) => {
    baileysRuntime = {
      default: module.default,
      Browsers: module.Browsers,
      DisconnectReason: module.DisconnectReason,
      makeCacheableSignalKeyStore: module.makeCacheableSignalKeyStore,
      fetchLatestWaWebVersion: module.fetchLatestWaWebVersion,
    };

    return baileysRuntime;
  });
}

type ConnectionState =
  | "idle"
  | "connecting"
  | "qr"
  | "open"
  | "closed"
  | "logged_out";

export type ChatSyncSink = (items: unknown[]) => void;

let currentSocket: WASocket | null = null;
let connectionState: ConnectionState = "idle";
let latestQr: string | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectDelay = 2000;
let stopped = false;
let connecting = false;
let pairingRequestInProgress = false;
let socketGeneration = 0;
let authCleanupPromise: Promise<void> | null = null;
let linkAttemptActive = false;
let confirmationSent = false;
let chatSyncSink: ChatSyncSink | null = null;

const pendingCredentialWrites = new Set<Promise<void>>();

const PAIRING_READY_TIMEOUT = 60_000;
const PAIRING_SETTLE_DELAY = 3_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getConnectionState(): ConnectionState {
  return connectionState;
}

function isWhatsAppConnected(): boolean {
  return connectionState === "open";
}

function clearReconnectTimer(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function getDisconnectDetails(error: unknown) {
  const err = error as {
    name?: string;
    message?: string;
    output?: { statusCode?: number };
  } | null;

  return {
    name: err?.name || "UnknownError",
    message: err?.message || String(error),
    statusCode: err?.output?.statusCode ?? null,
  };
}

function getJidType(jid: string): string {
  return jid.split("@").pop() || "unknown";
}

function isValidDownloadJid(jid: string): boolean {
  const clean = jid.trim();

  return (
    /^\d{8,16}@s\.whatsapp\.net$/.test(clean) ||
    /^\d{5,25}-\d{5,25}@g\.us$/.test(clean)
  );
}

/**
 * Chat-sync hooks are active only during the dedicated sync workflow.
 */
export function setChatSyncSink(sink: ChatSyncSink | null): void {
  chatSyncSink = sink;
}

export function getChatSyncSocket(): WASocket | null {
  if (!currentSocket || connectionState !== "open") {
    return null;
  }

  return currentSocket;
}

function emitChatSyncRecords(items: unknown[]): void {
  if (!chatSyncSink || !items.length) return;

  try {
    chatSyncSink(items);
  } catch (error) {
    console.warn(
      "[ChatSync] Event sink failed:",
      error instanceof Error ? error.message : "Unknown error",
    );
  }
}

export function getWhatsAppStatus() {
  const state = getConnectionState();

  return {
    connected: isWhatsAppConnected(),
    state,
    account: isWhatsAppConnected()
      ? currentSocket?.user?.id || null
      : null,
    hasQr: Boolean(latestQr),
    connecting: state === "connecting" || state === "qr",
  };
}

export function getLatestQr(): string | null {
  return latestQr;
}

async function clearLoggedOutAuthFiles(): Promise<void> {
  if (authCleanupPromise) {
    await authCleanupPromise;
    return;
  }

  authCleanupPromise = (async () => {
    await clearStoredAuthState();

    console.log(
      "[Connection] Logged-out encrypted Supabase auth data cleared.",
    );
  })();

  try {
    await authCleanupPromise;
  } finally {
    authCleanupPromise = null;
  }
}

async function resetLoggedOutSession(): Promise<void> {
  stopped = true;
  clearReconnectTimer();
  socketGeneration++;

  currentSocket = null;
  latestQr = null;
  linkAttemptActive = false;
  confirmationSent = false;

  await clearLoggedOutAuthFiles();

  connectionState = "idle";
  stopped = false;
}

export async function startWhatsApp(): Promise<void> {
  const state = getConnectionState();

  if (connecting) return;

  if (
    currentSocket &&
    (state === "connecting" || state === "qr" || isWhatsAppConnected())
  ) {
    return;
  }

  if (state === "logged_out") {
    await resetLoggedOutSession();
  }

  stopped = false;
  clearReconnectTimer();

  await connect();
}

export async function stopWhatsApp(): Promise<void> {
  stopped = true;
  clearReconnectTimer();
  socketGeneration++;

  const socket = currentSocket;

  currentSocket = null;
  latestQr = null;
  connectionState = "closed";

  if (socket) {
    try {
      socket.end(new Error("J.A.R.V.I.S. worker run finished."));
    } catch (error) {
      console.warn(
        "[Connection] Socket shutdown warning:",
        getDisconnectDetails(error),
      );
    }
  }

  await delay(150);

  while (pendingCredentialWrites.size > 0) {
    await Promise.allSettled([...pendingCredentialWrites]);
  }

  await flushAuthWrites();
}

async function waitForPairingSocket(
  timeoutMs = PAIRING_READY_TIMEOUT,
): Promise<WASocket> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const state = getConnectionState();

    if (stopped || state === "logged_out") {
      throw new Error("WhatsApp session logged out.");
    }

    if (isWhatsAppConnected()) {
      throw new Error("WhatsApp is already connected.");
    }

    if (state === "closed" && !connecting) {
      throw new Error("WhatsApp connection closed.");
    }

    const socket = currentSocket;

    if (socket && (state === "connecting" || state === "qr")) {
      return socket;
    }

    if (!socket && !connecting) {
      await startWhatsApp();
    }

    await delay(250);
  }

  throw new Error("WhatsApp pairing initialization timed out.");
}

export async function requestWhatsAppPairingCode(
  phoneNumber: string,
): Promise<string> {
  const cleanNumber = phoneNumber.replace(/\D/g, "");

  if (!/^\d{8,15}$/.test(cleanNumber)) {
    throw new Error("Enter a valid phone number with country code.");
  }

  if (pairingRequestInProgress) {
    throw new Error("A pairing request is already processing.");
  }

  if (isWhatsAppConnected()) {
    throw new Error("WhatsApp is already connected.");
  }

  pairingRequestInProgress = true;

  const previousLinkAttempt = linkAttemptActive;

  if (!linkAttemptActive) {
    confirmationSent = false;
  }

  linkAttemptActive = true;

  try {
    if (getConnectionState() === "logged_out") {
      await resetLoggedOutSession();
      linkAttemptActive = true;
    }

    const state = getConnectionState();

    if (!currentSocket || state === "closed" || state === "idle") {
      await startWhatsApp();
    }

    const socket = await waitForPairingSocket();

    await delay(PAIRING_SETTLE_DELAY);

    if (
      currentSocket !== socket ||
      stopped ||
      getConnectionState() === "closed" ||
      getConnectionState() === "logged_out"
    ) {
      throw new Error("WhatsApp connection changed before pairing.");
    }

    if (isWhatsAppConnected()) {
      throw new Error("WhatsApp is already connected.");
    }

    console.log("[Connection] Requesting pairing code.");

    const code = await socket.requestPairingCode(cleanNumber);

    latestQr = null;

    console.log("[Connection] Pairing code generated.");

    return code;
  } catch (error) {
    if (!isWhatsAppConnected()) {
      linkAttemptActive = previousLinkAttempt;
    }

    console.error(
      "[Connection] Pairing failed:",
      getDisconnectDetails(error),
    );

    throw error;
  } finally {
    pairingRequestInProgress = false;
  }
}

function scheduleReconnect(): void {
  if (
    stopped ||
    reconnectTimer ||
    getConnectionState() === "logged_out"
  ) {
    return;
  }

  const waitTime = reconnectDelay;

  console.log(
    `[Connection] Reconnecting in ${Math.round(waitTime / 1000)} seconds.`,
  );

  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;

    if (
      stopped ||
      connecting ||
      currentSocket ||
      getConnectionState() === "logged_out"
    ) {
      return;
    }

    try {
      await connect();
    } catch (error) {
      console.error(
        "[Connection] Reconnect failed:",
        getDisconnectDetails(error),
      );

      scheduleReconnect();
    }
  }, waitTime);

  reconnectDelay = Math.min(reconnectDelay * 2, 60_000);
}

async function connect(): Promise<void> {
  if (connecting || stopped) return;

  connecting = true;
  connectionState = "connecting";

  const generation = ++socketGeneration;

  try {
    // Baileys 7 is ESM-only. Load runtime APIs dynamically.
    const baileys = await loadBaileysRuntime();

    const makeWASocket = baileys.default;
    const { Browsers, DisconnectReason, makeCacheableSignalKeyStore, fetchLatestWaWebVersion } =
      baileys;

    const { state, saveCreds } = await createAuthState();

    console.log("[Connection] Auth state loaded.");
    console.log("[Connection] Fetching WhatsApp Web version...");

    const versionResult = await fetchLatestWaWebVersion({
      signal: AbortSignal.timeout(15_000),
    });

    if (!versionResult.isLatest) {
      console.warn(
        "[Connection] Latest version unavailable. Using returned version.",
      );
    }

    const version = versionResult.version;

    console.log(
      `[Connection] WhatsApp Web version: ${version.join(".")}`,
    );

    if (stopped || generation !== socketGeneration) return;

    const logger = pino({ level: "silent" });

    const auth = {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    };

    const socket = makeWASocket({
      version,
      auth,
      logger,
      printQRInTerminal: false,
      browser: Browsers.windows("Chrome"),
      markOnlineOnConnect: false,
      keepAliveIntervalMs: 30_000,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
    });

    currentSocket = socket;
    connectionState = "connecting";
    latestQr = null;

    socket.ev.on("creds.update", () => {
      const write = saveCreds();

      pendingCredentialWrites.add(write);

      void write
        .catch((error) => {
          console.error(
            "[Connection] Credential persistence failed:",
            getDisconnectDetails(error),
          );
        })
        .finally(() => {
          pendingCredentialWrites.delete(write);
        });
    });

    // Chat directory events
    socket.ev.on("messaging-history.set", ({ chats, contacts }) => {
      emitChatSyncRecords([
        ...(chats || []),
        ...(contacts || []),
      ]);
    });

    socket.ev.on("chats.upsert", (chats) => {
      emitChatSyncRecords(chats);
    });

    socket.ev.on("chats.update", (chats) => {
      emitChatSyncRecords(chats);
    });

    socket.ev.on("contacts.upsert", (contacts) => {
      emitChatSyncRecords(contacts);
    });

    socket.ev.on("contacts.update", (contacts) => {
      emitChatSyncRecords(contacts);
    });

    // Connection events
    socket.ev.on("connection.update", (update) => {
      if (
        currentSocket !== socket ||
        generation !== socketGeneration
      ) {
        return;
      }

      const { connection, lastDisconnect, qr } = update;

      if (connection === "connecting") {
        connectionState = "connecting";
        console.log("[Connection] WhatsApp connecting...");
      }

      if (qr) {
        if (!linkAttemptActive) {
          confirmationSent = false;
        }

        linkAttemptActive = true;
        latestQr = qr;

        if (!isWhatsAppConnected()) {
          connectionState = "qr";
        }

        console.log("[Connection] QR event received.");
      }

      if (connection === "open") {
        connectionState = "open";
        latestQr = null;
        reconnectDelay = 2_000;
        stopped = false;

        clearReconnectTimer();

        console.log(
          "[Connection] WhatsApp connected successfully.",
        );

        if (
          linkAttemptActive &&
          !confirmationSent &&
          socket.user?.id
        ) {
          const ownJid = socket.user.id;

          confirmationSent = true;
          linkAttemptActive = false;

          void safeSendText(
            socket,
            ownJid,
            "J.A.R.V.I.S. WhatsApp linked successfully.",
          ).catch((error) => {
            console.error(
              "[Connection] Confirmation message failed:",
              getDisconnectDetails(error),
            );
          });
        }
      }

      if (connection === "close") {
        const details = getDisconnectDetails(
          lastDisconnect?.error,
        );

        const statusCode = details.statusCode;

        latestQr = null;

        if (currentSocket === socket) {
          currentSocket = null;
        }

        console.error(
          "[Connection] Disconnect details:",
          details,
        );

        if (statusCode === DisconnectReason.loggedOut) {
          connectionState = "logged_out";
          stopped = true;
          linkAttemptActive = false;
          confirmationSent = false;

          clearReconnectTimer();
          socketGeneration++;

          console.error("[Connection] WhatsApp logged out.");

          void clearLoggedOutAuthFiles().catch((error) => {
            console.error(
              "[Connection] Auth cleanup failed:",
              getDisconnectDetails(error),
            );
          });

          return;
        }

        connectionState = "closed";

        console.error(
          `[Connection] WhatsApp disconnected. Status: ${
            statusCode ?? "unknown"
          }`,
        );

        scheduleReconnect();
      }
    });

    // Incoming text commands are disabled.
    // Message bodies are not stored or forwarded to the directory.
    socket.ev.on("messages.upsert", ({ messages }) => {
      if (messages.length > 0) {
        console.info(
          `[Messages] Ignored ${messages.length} incoming message(s); commands are disabled.`,
        );
      }
    });
  } catch (error) {
    if (generation === socketGeneration) {
      connectionState = "closed";
      latestQr = null;
      currentSocket = null;
    }

    console.error(
      "[Connection] Initialization failed:",
      getDisconnectDetails(error),
    );

    if (!stopped && generation === socketGeneration) {
      scheduleReconnect();
    }
  } finally {
    connecting = false;
  }
}

/**
 * Send a validated file to a WhatsApp chat or group.
 * This is for user-authorized media delivery only.
 */
export async function sendDownloadedDocument(
  jid: string,
  filePath: string,
  fileName: string,
  mimetype: string,
  caption: string,
): Promise<void> {
  const socket = currentSocket;

  if (!socket || connectionState !== "open") {
    throw new Error(
      "WhatsApp is not connected; the file cannot be delivered right now.",
    );
  }

  const targetJid = jid.trim();

  if (!isValidDownloadJid(targetJid)) {
    throw new Error(
      `Unsupported WhatsApp destination type: ${getJidType(targetJid)}`,
    );
  }

  const fileInfo = await stat(filePath);

  if (!fileInfo.isFile() || fileInfo.size <= 0) {
    throw new Error("Invalid or empty download file.");
  }

  const maxBytes = 1_500 * 1024 * 1024;

  if (fileInfo.size > maxBytes) {
    throw new Error(
      "Downloaded file exceeds the configured 1.5 GB delivery limit.",
    );
  }

  const safeFileName =
    fileName.replace(/[\\/\0\r\n]/g, "_").slice(0, 180) ||
    "jarvis-media.bin";

  const safeMimeType =
    mimetype.slice(0, 120) || "application/octet-stream";

  const safeCaption = caption.slice(0, 900);

  console.log(
    `[Download Delivery] Sending document to destination type=${getJidType(
      targetJid,
    )}, file=${safeFileName}`,
  );

  await safeSendMessage(socket, targetJid, {
    document: { url: filePath },
    mimetype: safeMimeType,
    fileName: safeFileName,
    caption: safeCaption,
  });

  console.log(
    `[Download Delivery] Document sent successfully to destination type=${getJidType(
      targetJid,
    )}`,
  );
}
