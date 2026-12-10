# J.A.R.V.I.S. Worker

Private, ephemeral GitHub Actions worker for the J.A.R.V.I.S. Movie Console.

This repository is designed for `masterhub206-wq/jarvis-worker`. It contains no always-on server and no WhatsApp text-command handler. The only supported tasks are website-initiated WhatsApp pairing and movie delivery jobs reserved in Supabase.

## GitHub Actions secrets

Add these repository secrets:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SESSION_SECRET` — 32-byte Base64 or 64-character hex encryption key. It must exactly match the `SESSION_SECRET` value configured in Vercel; the Worker uses it for Baileys auth encryption and to decrypt pairing-code phone numbers stored encrypted in Supabase.
- `SESSION_ID` — use `jarvis-primary` unless intentionally changing the session namespace.

Generate a new encryption key locally (do not send it in chat):

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```
- `MOCHI_API_KEY`

Optional repository variable:

- `CINESUBZ_API_BASE_URL` — defaults to `https://mochi-apis.koyeb.app`.

The workflows use GitHub's short-lived `GITHUB_TOKEN` with `actions: write` to dispatch the next queued job. Do not create or commit a token file.

## How it works

1. Vercel inserts a validated job into Supabase and calls `jarvis_claim_next_job()`.
2. The Worker workflow is dispatched with only the job UUID.
3. The runner reads the job from Supabase, verifies the lease, resolves the selected CineSubz quality, and downloads only from the approved HTTPS R2 host.
4. It loads the AES-256-GCM encrypted Baileys session, sends the file, closes the socket, and removes its temporary directory.
5. It marks the job completed/failed, releases the database lease, and dispatches the next queued job.

Pairing uses `pair.yml` and the same exclusive session lease. The QR/pairing code and status are stored temporarily in `jarvis_pairing_state` for the protected Vercel website to display.

## Limits

- A runner has finite disk, runtime, and network capacity. The current download cap is 1.5 GB; WhatsApp may impose additional delivery constraints.
- Baileys is an unofficial WhatsApp Web client. Reconnection and delivery behavior must be validated with the actual account.
- Keep the repository private. Never upload session files, API keys, service-role keys, or encryption secrets into the repository.
