# Worker patch — WhatsApp Chat Sync

Copy these files into `masterhub206-wq/jarvis-worker`:
- `.github/workflows/sync-chats.yml`
- `src/worker/sync-chats.ts`

Then apply the exact additive patch in `PATCHES/connection.ts.patch-instructions.md` to the existing `src/bot/connection.ts`.

The existing Worker repository connection is read-only from this ChatGPT session, so these files are provided for manual upload.

Run `npm run verify` after applying the patch. This patch has not been run against your live WhatsApp account. Baileys history sync can be partial. Broadcast lists and channels are shown as unsupported for delivery; LID addresses are not marked selectable until a verified mapping exists.
