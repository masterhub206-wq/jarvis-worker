import type { AnyMessageContent, WASocket } from "@whiskeysockets/baileys";
const MAX_PENDING_OUTGOING = 100;
const OUTGOING_INTERVAL_MS = 100;
let queue: Promise<void> = Promise.resolve();
let pending = 0;
let lastSentAt = 0;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export function safeSendMessage(sock: WASocket, jid: string, content: AnyMessageContent): Promise<Awaited<ReturnType<WASocket["sendMessage"]>>> {
  if (pending >= MAX_PENDING_OUTGOING) return Promise.reject(new Error("Outgoing WhatsApp queue is full."));
  pending += 1;
  const task = queue.then(async () => {
    const wait = Math.max(0, OUTGOING_INTERVAL_MS - (Date.now() - lastSentAt));
    if (wait) await delay(wait);
    const result = await sock.sendMessage(jid, content);
    lastSentAt = Date.now();
    return result;
  }).finally(() => { pending -= 1; });
  queue = task.then(() => undefined, (error) => console.error("[WhatsAppDelivery] Send failed:", error instanceof Error ? error.message : "Unknown error"));
  return task;
}
export async function safeSendText(sock: WASocket, jid: string, text: string): Promise<void> {
  await safeSendMessage(sock, jid, { text });
}
