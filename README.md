# OnyxBase V10 Supreme

Key-value records and files stored in **your own Telegram Saved Messages**, over MTProto.
No bot, no channel, no external database, no passwords.

## Setup

1. Copy `.env.example` to `.env` and fill in `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `ONYXBASE_SESSION_SECRET` and `ONYXBASE_ADMIN_PHONE`.
2. `npm install && npm run build && npm start`
3. Sign in with your Telegram phone number or QR code.

## Architecture

```
routes ─ withAccount (unit of work) ─ data-store (domain logic)
                                   └─ KV engine (cache, index, packing, recovery)   src/lib/kvdb
                                        └─ MTProto core (pool, scheduler, flood-wait) src/lib/mtproto
                                             └─ Saved Messages
```

| Message | Content |
|---|---|
| `#onyxkv` text | one record, edited in place on update |
| `#onyxkv` document | gzip pack (batches, large values) |
| `#onyxidx rev=N` pinned document | key → message id and version |
| `#onyxfile` document | file or file part |

A credential is the user's MTProto session sealed with AES-256-GCM. The server stores no sessions.

## Guarantees and limits

- Success is returned only after Telegram confirms records and index. Otherwise the API answers 503.
- Writes spanning several messages are not atomic. Writes on different server instances are last-write-wins and can lose an index update under heavy concurrency on the same account.
- Each cold instance loads the account's whole database. This suits thousands of records, not millions.
- Telegram flood limits apply (429 with `Retry-After`).
- A holder of `ONYXBASE_SESSION_SECRET` plus a credential or public link can reach that Telegram account. Guard the secret.
- Public links carry a sealed, non-authenticating capability, so they are long.
- MTProto needs TCP: use a Node host (Vercel functions work). Cloudflare Workers is not supported.
- Realtime polling, webhooks and caches are per instance.
- **Serverless risk:** Telegram can permanently revoke a session (`AUTH_KEY_DUPLICATED`) if one auth key connects from different IPs at the same time. Serverless hosts may run parallel instances. For heavy or concurrent use, run a single long-lived Node server.

## Admin

The account whose Telegram phone equals `ONYXBASE_ADMIN_PHONE` is the administrator: health, statistics, errors,
maintenance and user suspension. It cannot read other users' data. Set `ONYXBASE_REGISTRY_TOKEN`
(shown in the console) to persist the user list.

## Migrating from the Bot API version

Old data stays in the old bot chat; nothing is deleted. On the **old** deployment export your data, then import it here:

```
OLD_URL=... OLD_KEY=... NEW_URL=... NEW_KEY=... node scripts/migrate.mjs
```

The script copies records, then reads each one back and compares it. Files must be downloaded and re-uploaded.
Removed: email/password accounts, bot webhook, Telegram config screens and the libSQL `/api/v5/*` surface
(use `/api/v10/kv`, `/api/files`).

## Tests

```
npx tsx --test tests/kv-engine.test.ts
npm run build && bash tests/run-integration.sh   # fake Telegram, real app
```

Live verification against your account: Settings → *Run live storage self-test*.

## Deployment

Every push runs `.github/workflows/deploy.yml`: typecheck and tests, then a Vercel deployment
(`main` → production, other branches → preview). It needs the `VERCEL_TOKEN` Actions secret.
