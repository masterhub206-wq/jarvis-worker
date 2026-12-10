# Required patch to `src/bot/connection.ts`

The sync worker expects these exports and event handlers. Add the following near the module-level state declarations:

```ts
type ChatSyncSink = (items: unknown[]) => void;
let chatSyncSink: ChatSyncSink | null = null;

export function setChatSyncSink(sink: ChatSyncSink | null): void {
  chatSyncSink = sink;
}

export function getChatSyncSocket(): WASocket | null {
  return currentSocket;
}
```

Inside `connect()`, after `const sock = makeWASocket({...})` and `currentSocket = sock`, add:

```ts
const emitChats = (items: unknown[]) => {
  try { chatSyncSink?.(items); }
  catch (error) {
    console.warn("[ChatSync] Could not collect WhatsApp chat event:",
      error instanceof Error ? error.message : "unknown");
  }
};

// History-sync payload shape: { chats, contacts, ... }
sock.ev.on("messaging-history.set", (payload) => {
  emitChats([...(payload.chats || []), ...(payload.contacts || [])]);
});
sock.ev.on("chats.upsert", (items) => emitChats(items));
sock.ev.on("chats.update", (items) => emitChats(items));
sock.ev.on("contacts.upsert", (items) => emitChats(items));
```

Do not remove the existing connection, credential persistence, reconnect, or incoming-message handlers.
Baileys history events are not guaranteed to contain every chat. The sync script also fetches participating groups where supported.
