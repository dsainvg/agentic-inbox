# Configuration Reference

## wrangler.jsonc — top-level settings

| Key | Description |
|---|---|
| `name` | Worker name (`agentic-inbox`) |
| `main` | Entry point (`./workers/app.ts`) |
| `compatibility_date` | `2025-11-28` |
| `compatibility_flags` | `["nodejs_compat"]` |

## Environment variables (`vars`)

| Variable | Required | Description |
|---|---|---|
| `DOMAINS` | Yes | Comma-separated list of domains to receive email for (e.g. `example.com, mail.example.com`) |
| `EMAIL_ADDRESSES` | No | Comma-separated allowlist of specific mailbox addresses. If set, only these addresses can be created as mailboxes. |
| `OPENROUTER_MODEL` | No | OpenRouter model used when `OPENROUTER_API_KEY` is configured; defaults to `openrouter/free`. |
| `OPENROUTER_BASE_URL` | No | Optional OpenRouter API base URL override for compatible gateways. |
| `EXTERNAL_INTAKE_TOKEN` | Yes for public intake | Secret token required by `POST /api/v1/external/mailboxes/:mailboxId/messages`; public submissions are quarantined by default. |
| `ATTACHMENT_SCAN_ENDPOINT` | No | Optional HTTP malware scanner endpoint. When unset, no scanning runs and allowed files (MIME allowlist + 10 MB limit) are marked available immediately. Set it to require a `{"clean": true}` verdict before downloads are served. |
| `APPWRITE_ENDPOINT` | No | Appwrite Storage REST endpoint used when R2 is unavailable. |
| `APPWRITE_PROJECT_ID` | No | Appwrite project ID for attachment fallback. |
| `APPWRITE_API_KEY` | No | Server-side Appwrite API key; never expose it to the browser. |
| `APPWRITE_BUCKET_ID` | No | Appwrite Storage bucket ID for attachment fallback. |
| `ATTACHMENT_SCAN_TOKEN` | No | Optional bearer token sent to the attachment scanner. |

## Secrets

Set secrets with `wrangler secret put <NAME>`:

| Secret | Required | Description |
|---|---|---|
| `SESSION_SECRET` | Yes | Signs and verifies all session JWT cookies. Use a long random string (≥ 32 chars). Rotate by setting a new value (existing sessions will be invalidated). |
| `OPENROUTER_API_KEY` | No | Enables OpenRouter as the primary AI provider; Workers AI remains the fallback. Keep it in `.dev.vars` locally or as a Wrangler secret; never expose it to the browser. |
| `EXTERNAL_INTAKE_TOKEN` | No | Enables the public intake endpoint when set; use a random secret and send it as `X-Intake-Token`. |
| `SMTP_USER` / `SMTP_PASS` | No | Outbound SMTP credentials. Without them, outbound mail is not sent. |
| `APPWRITE_API_KEY` | No | Server-side Appwrite key used for attachment storage when `ATTACHMENTS` is not bound. |
| `ATTACHMENT_SCAN_TOKEN` | No | Bearer token sent to `ATTACHMENT_SCAN_ENDPOINT`; without a scanner, allowed attachments are available immediately and can still be released manually via `POST /api/v1/attachments/:id/release`. |

Attachment storage is optional. Priority is `ATTACHMENTS` (R2) → Appwrite → no backend, where mail still persists and attachment bytes are skipped.

## Bindings (`wrangler.jsonc`)

| Binding | Type | Name in code | Description |
|---|---|---|---|
| `DB` | D1 Database | `env.DB` | Primary data store — all mailbox, email, user, and hierarchy data |
| `AI` | Workers AI | `env.AI` | LLM inference for the email agent |
| `EmailAgent` | Durable Object | `env.EmailAgent` | Persistent WebSocket chat agent |
| `ATTACHMENTS` | R2 Bucket | `env.ATTACHMENTS` | Private bucket for inbound attachment bytes. D1 stores messages and attachment metadata. |

### D1 database binding example

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "agentic-inbox-db",
    "database_id": "<your-database-id>"
  }
]
```

### Durable Object binding example

```jsonc
"durable_objects": {
  "bindings": [
    { "name": "EmailAgent", "class_name": "EmailAgent" }
  ]
},
"migrations": [
  { "tag": "v1", "new_sqlite_classes": ["EmailAgent"] }
]
```

### Workers AI binding example

```jsonc
"ai": { "binding": "AI" }
```

### R2 attachment storage

The checked-in Wrangler config binds `ATTACHMENTS` to `agentic-inbox-attachments`.

```jsonc
"r2_buckets": [
  { "binding": "ATTACHMENTS", "bucket_name": "agentic-inbox-attachments" }
]
```

For a new Cloudflare account, create the bucket before deploying:

```bash
npx wrangler r2 bucket create agentic-inbox-attachments
```

Keep the bucket private. Attachment links use the app's session and mailbox permissions. Supported PDFs, images, and text files open in a new tab. The existing MIME allowlist and 10 MiB per-file limit apply.

The composer uses R2 to store draft and sent attachments. A message can contain up to 20 files, with a 10 MiB per-file limit and an 18 MiB total. If a scanner is configured, files must pass the scan before they can be saved to the draft.

Deployments without an R2 binding can use the `APPWRITE_*` fallback. With neither backend configured, incoming messages are saved without attachment files. Existing Appwrite attachments remain readable while those credentials are configured.

The app's SQL backup omits attachment files and metadata. A full restore removes existing attachment references and queues their R2 objects for deletion.

## Hierarchy & agent limits

These are hardcoded in `workers/lib/hierarchy.ts` as `HIERARCHY_LIMITS`:

| Limit | Value | Description |
|---|---|---|
| `groups` | 64 | Maximum group tree depth |
| `members` | 256 | Maximum mailboxes per group |
| `rules` | 500 | Maximum scoped automation rules |
| `memory` | 4000 chars | Maximum content per memory block |
| `prompt` | 32768 chars | Maximum total merged prompt length |
| `name` | 100 chars | Maximum name length for groups/rules |
| `actions` | 20 | Maximum actions per automation rule |
| `requestBytes` | 131072 (128 KB) | Maximum request body size for hierarchy API |

## Per-mailbox settings (stored as JSON in `mailboxes.settings`)

| Key | Description |
|---|---|
| `systemPrompt` | Custom system prompt prepended to the agent's base prompt for this mailbox |
| `forwardTo` | Email address to forward all inbound mail to |

These are managed via the Settings UI or the `/api/v1/mailboxes/:id/settings` endpoint.
