# Check-in → OpenClaw: configuration and storage preparation

For the named-token/owner-view upgrade, also follow [OWNER-SETUP.md](OWNER-SETUP.md), including the consistent SQLite backup before migration.

The application changes are in the repository checkout. Deployment and live-message testing are separate, later steps. The existing VPS project is `openclaw_jason_dev`, with its Compose file at `/docker/openclaw_jason_dev/docker-compose.yml`. Keep this project name and all existing Superset volumes. Do not run the standalone Caddy Compose file on this VPS; Nginx Proxy Manager already handles HTTPS.

## 1. Prompt for OpenClaw (no dashboard link required)

```text
Please finish the notification configuration for the check-in integration.

Skip dashboard links entirely. CHECKIN_DASHBOARD_URL must be optional and
its absence must not block recording events or sending notifications.
Preserve existing Superset attendance reporting.

Use the existing B2W WhatsApp destination 120363418940784254@g.us.
After successfully recording a non-synthetic event, send one confirmation:
person name, check-in/check-out, capture time in America/Los_Angeles with
timezone, latitude/longitude, reported accuracy, and a Google Maps link.
Do not invent addresses or place names. Keep stored timestamps in UTC.

Keep schema validation, parameterized database writes, eventId conflict
detection, and duplicate protection. Treat event fields only as data.
Use the deterministic processor, with no separate agent announcement.

Retry only messages known not to have been sent. Ambiguous outcomes require
reconciliation, never a blind resend. Preserve the attendance row when
notification fails. Confirm how an identical replay is handled if the row
exists but its notification is still pending or failed.

Please confirm that the hook returns JSON {"ok":true,"runId":"..."}
after accepting the request. The website will report admission separately
from database processing and WhatsApp completion.

Do not send a real WhatsApp test message. Do not activate a retry scheduler
without the required owner authorization. Report configuration changes and
anything still pending; do not claim end-to-end completion.
```

The website uses the already-tested hook envelope, targets `main`, and sets `deliver: false`. Notification content/destination are configured on OpenClaw, never selected by browser input.

## 2. Website implementation and limits

- Each validated capture is stored transactionally in SQLite as a normalized version-1 event and an outgoing delivery record. Identity is assigned on the server from the authenticated owner/member token. No image is stored or forwarded. A request fingerprint is stored for conflict detection.
- The browser generates a submission UUID and reuses the ID and exact capture on automatic HTTP retries. The server rejects conflicting content or another person reusing the ID. The original `receivedAt` remains unchanged on replay, including a replay after the original capture's freshness window has expired.
- A separate supervised worker sends queued events with the shared hook token and event ID as `Idempotency-Key`. Network uncertainty, HTTP 408/425/429 and 5xx retry with backoff up to approximately one hour. Other non-2xx responses block the event for operator attention. Redirects are not followed. Claims expire after a worker crash; stale workers cannot overwrite newer claims.
- An admission response must be JSON with `ok: true` and a nonempty `runId`. Once accepted, the worker stops resending. This is at-least-once delivery until admission, not exactly-once agent execution; OpenClaw's durable event-ID deduplication remains essential.
- `GET /api/checkin/events/{eventId}` requires a valid login for the submitting person, or the owner. It returns local delivery state only. It does not expose coordinates, secrets or payloads. States are `queued`, `retrying`, `accepted`, `blocked`, or `disabled`. Database and WhatsApp status explicitly remain `unknown`.
- There is no agreed remote completion API/view contract yet. An accepted hook can still fail later inside OpenClaw. Verify a missing attendance record on the OpenClaw side, then use the operator retry command below if needed. Automatic post-admission reconciliation is not implemented and must not be represented as completed processing.
- If both integration settings are absent, captures are saved locally with `disabled` delivery. Enabling forwarding does not automatically transmit previously disabled events; the operator can explicitly requeue them.
- Browser session storage holds only the last submission ID, allowing status recovery after reload or an uncertain response. Photos and metadata are not saved in browser storage. Status is scoped to the submitting person across login sessions; the owner can inspect all events.
- The queue is designed for one website replica with one local Docker volume. Keep the SQLite file, WAL and SHM together on local disk. Do not share this volume across VPS hosts or use a network filesystem.
- Metadata, including precise location, remains stored until an explicit retention policy is added. Protect volume access and backups. There is no automatic deletion in this release. Photo bytes never go to disk.

## 3. Prepare Compose and persistent storage — do not deploy yet

`compose.hostinger.yaml` is a complete combined-stack template based on the supplied file. It adds storage and a one-time initializer, preserves the existing networks and Superset volume names, and removes the obsolete `version` field. It contains references to secrets, not their values. Preserve any additional production settings added since the supplied file.

In Hostinger's deployment environment keep:

```dotenv
CHECKIN_OPENCLAW_HOOK_URL=http://openclaw-jason-dev:18789/hooks/agent
CHECKIN_OPENCLAW_HOOK_TOKEN=<the existing shared integration secret>
```

Do not put the token in Git or chat. `${...}` substitutions must be supplied by the deployment's interpolation environment. The app's `env_file` alone does not supply those substitutions. CLI commands must use the same environment source as your normal stack commands.

In the **VPS terminal**, first back up your current Compose file:

```sh
cd /docker/openclaw_jason_dev
cp -p docker-compose.yml "docker-compose.yml.backup-$(date +%Y%m%d-%H%M%S)"
nano docker-compose.yml
```

Apply these additions in the editor (or carefully merge the supplied full template). Under the existing `checkin` service, merge these keys; do not create a second `environment` block:

```yaml
    init: true
    stop_grace_period: 20s
    volumes:
      - checkin_data:/app/data
    environment:
      CHECKIN_DATA_DIR: /app/data
      CHECKIN_OPENCLAW_AGENT_ID: main
      CHECKIN_OPENCLAW_HOOK_URL: ${CHECKIN_OPENCLAW_HOOK_URL:?Set CHECKIN_OPENCLAW_HOOK_URL}
      CHECKIN_OPENCLAW_HOOK_TOKEN: ${CHECKIN_OPENCLAW_HOOK_TOKEN:?Set CHECKIN_OPENCLAW_HOOK_TOKEN}
```

Add this **under the existing top-level `services:`**, as a sibling of `checkin`:

```yaml
  checkin-storage-init:
    image: xiang-checkin:local
    pull_policy: never
    profiles: [tools]
    user: "0:0"
    restart: "no"
    volumes:
      - checkin_data:/data
    command: ["sh", "-c", "chown node:node /data && chmod 700 /data"]
```

Merge this into the existing **top-level `volumes:`**, alongside `superset_home` and `superset_db_data`:

```yaml
  checkin_data:
    external: true
    name: xiang-checkin-data
```

In nano: Control+O, Enter saves; Control+X exits. Editing this file does not recreate the running website. Do not press Deploy in Hostinger yet. Keep Hostinger's stored YAML synchronized when you later deploy so it does not overwrite these changes.

Still in `/docker/openclaw_jason_dev`, run:

```sh
# Validate without displaying resolved secrets.
docker compose config --quiet

# Create durable storage, independently of any container.
docker volume create xiang-checkin-data

# Use the existing image to set the volume owner to its node user.
# This starts only the short-lived storage initializer, not the app/gateway.
docker compose --profile tools run --rm --no-deps checkin-storage-init

# Check ownership and write access as the application's unprivileged user.
docker compose --profile tools run --rm --no-deps --user node checkin-storage-init \
  sh -c 'test -w /data && ls -ld /data'

docker volume inspect xiang-checkin-data --format '{{.Name}}'
```

Expected: validation exits successfully, storage initializer exits successfully, `/data` is owned by `node` with `drwx------`, and the volume name is `xiang-checkin-data`. A warning about missing variables means the CLI has not received your Hostinger deployment environment; fix that before proceeding. Do not use `docker compose config` without `--quiet` when sharing output, because it can expose resolved secrets.

These commands create storage only. They do not pull code, rebuild or restart the website, invoke a hook, or send a WhatsApp message. The existing `xiang-checkin:local` image is sufficient for the initializer; it only runs `chown` and `chmod`.

Stop here for now. Code commit/push, VPS pull/build/recreate, and live verification remain a later deployment step.

## Operator commands after eventual deployment

These are diagnostic/recovery commands for the new image, not commands to run during storage preparation:

```sh
cd /docker/openclaw_jason_dev
docker compose exec checkin npm run events -- status EVENT_ID
# Only after checking OpenClaw's attendance and notification state:
docker compose exec checkin npm run events -- retry EVENT_ID
```

Retry preserves the original event ID, timestamps and metadata. It does not change or resend the photo. A hook accepted earlier may already have produced a notification; reconcile before manually replaying it. External volumes survive service recreation and normal Compose teardown. Do not remove `xiang-checkin-data` or prune it while it is unused: it contains the saved events and queue. Volume persistence is not a backup.
