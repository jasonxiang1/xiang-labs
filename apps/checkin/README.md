# Private photo check-in

A separate Astro app for `https://checkin.jasonxiang.com`. The repository root remains the static landing site. The flow is **token login → Check in/out → in-page camera → Snap photo → automatic photo/location validation**. No file picker, EXIF extraction, native-camera handoff, or manual upload is used.

This app validates captures, saves attendance metadata locally, and optionally forwards it to OpenClaw for database processing and notifications. The existing environment-managed token belongs to Jason, the owner. Owners can issue individual member tokens tied to stable person IDs and names. Browser location and timestamps are client-supplied and do not prove physical attendance.

## Review locally on your Mac

Run from the check-in app directory using Node 24:

```sh
cd /Users/fengxiang/github_projects/xiang-labs/apps/checkin
source "$HOME/.nvm/nvm.sh"
nvm use 24
npm ci
npm run setup
npm run doctor
npm run dev
```

Open **http://localhost:4321**. On first setup, save the printed login token privately and paste it into the website. Existing valid credentials are preserved on setup reruns, so an existing token continues to work. The token cannot be recovered from its stored hash; use explicit rotation if it is lost.

Allow camera and location access when the browser asks. Click Check in or Check out, then Snap photo. The app opens your Mac webcam (or prefers the rear camera on a phone), captures a JPEG, obtains a current location reading, and submits automatically. Mac location may be approximate; any valid reported accuracy is accepted.

Keep the page open during capture. Cancel discards the capture. If location is denied, unavailable or times out, change this site's permissions if necessary and use Retry location in the page. A temporary photo can be reused only while its capture time remains close enough to the location reading; otherwise cancel and take another photo. Camera and location support cannot be guaranteed when permissions are blocked or device hardware/services are unavailable.

Localhost is accepted as a secure context for local browser review. A phone accessing your Mac's LAN IP is a different origin and generally needs HTTPS; this setup does not automatically expose the app to your phone. Test physical phones using an HTTPS deployment or a separately configured trusted HTTPS development origin. Do not disable the app's origin checks.

Stop a background Astro dev server with `npx astro dev stop` from this directory; use Control+C if running in the foreground. Restart after changing credentials. If port 4321 is occupied, stop the previous server or update CHECKIN_ORIGIN to match the actual address and port.

ExifTool and Perl are no longer needed. An older EXIFTOOL_PATH entry in an existing private configuration is ignored; existing credentials do not need regeneration.

## Credentials and configuration

| Command | Behavior |
| --- | --- |
| `npm run setup` | Generate missing credentials, write private configuration, print a new login token once; preserve valid existing credentials |
| `npm run setup -- --origin https://checkin.jasonxiang.com` | Configure an explicit production origin |
| `npm run doctor` | Check Node 24, credential/origin configuration and the JPEG decoder without printing secrets |
| `npm run token:rotate` | Explicitly replace the login token and show its replacement once; keep other settings |

All commands support `--config /path/to/.env`. CHECKIN_CONFIG_FILE can also select a configuration file. Setup defaults to the existing origin, or http://localhost:4321 for a new local setup. It refuses malformed existing credentials rather than silently replacing them. File changes use a lock and atomic replacement with owner-only permissions. The raw login token is never saved: only its SHA-256 digest is stored. Copy newly printed tokens into a password manager, not chat or GitHub.

Owner-token rotation invalidates owner sessions once the running server loads the new configuration. Member sessions remain valid unless their own token is replaced/revoked or the session-signing secret changes. Restart the app after rotation; for Docker, use `docker compose up -d --force-recreate checkin`. Rotation does not restart processes for you. Environment-managed tokens must be changed through their environment manager instead of the local rotation command.

| Variable | Purpose |
| --- | --- |
| CHECKIN_TOKEN_SHA256 | SHA-256 digest of a random 256-bit login token |
| CHECKIN_SESSION_SECRET | Independent random session-signing secret, at least 32 bytes |
| CHECKIN_ORIGIN | Exact website origin; local development uses http://localhost:4321; production requires HTTPS |
| CHECKIN_TRUSTED_PROXY_IPS | Optional comma-separated exact IPs of trusted reverse proxies; blank ignores forwarded IPs |
| CHECKIN_CONFIG_FILE | Optional path to the private configuration file, default apps/checkin/.env |

Development and production start commands validate configuration and the JPEG decoder before starting the server. Configuration is loaded from the selected file and environment; conflicting credential values cause a categorical error naming the variable without showing either value. Environment values override non-credential settings. Development requests recheck configuration, so changing the file while an older credential remains in the running environment requires a restart. The production bundle receives runtime configuration from the startup script; secrets are not embedded at build time.

Seven-day sessions use signed, host-only, HttpOnly, SameSite=Strict cookies (Secure on HTTPS). The token itself never enters browser storage or URLs. Logout expires that browser's cookie; copied stateless cookies remain valid until expiry or credential rotation. Keep check-in credentials separate from OpenClaw and GitHub credentials.

## Named members and owner attendance

Sign in with the existing owner token and open `/owner`, or follow the owner link on the capture page. Attendance defaults to **14 Pacific calendar days**, including today, and supports 7/30/90/365-day presets or custom inclusive dates. Filter by person and date; pages contain 50 events. This is read-only event history, without visit pairing, duration calculation, presence inference or attendance editing. Repeated check-ins/checkouts and any number of locations remain allowed.

Under **People & tokens**, select a saved name from the dropdown, click **Add member token**, and copy the generated token from its one-time dialog. Use the separate **Add a new person** action to save a name once; **Edit saved name** updates the selected roster entry. Members use the same token-only login page; their assigned name appears on the capture page. Names may be duplicated, and the owner can rename people without changing old event payloads. Tokens are random 256-bit secrets with only SHA-256 hashes stored. Replacing/revoking a member token invalidates its sessions immediately. The owner token stays managed by the existing credential CLI/environment and cannot be revoked on the website.

See [OWNER-SETUP.md](OWNER-SETUP.md) for the pre-deployment SQLite backup, transactional migration, API summary and ready-to-copy OpenClaw multi-person handoff. Existing cookies require a new login after upgrading, but existing raw login tokens remain usable. People, member hashes and event history share the current volume; no new environment variables or volumes are required.

## OpenClaw integration and existing Hostinger stack

See [HOSTINGER-INTEGRATION.md](HOSTINGER-INTEGRATION.md) for the OpenClaw notification prompt, event-delivery behavior, storage preparation commands, recovery limits and the combined-stack [Compose template](compose.hostinger.yaml). That guide prepares storage without deploying or sending live messages. Do not use the standalone Caddy stack below on the existing VPS with Nginx Proxy Manager.

Both `CHECKIN_OPENCLAW_HOOK_URL` and `CHECKIN_OPENCLAW_HOOK_TOKEN` must be configured to enable forwarding. The hook token must be at least 32 characters. The optional `CHECKIN_OPENCLAW_AGENT_ID` defaults to `main`. Both blank means local storage only; half-configured settings fail startup. `CHECKIN_DATA_DIR` defaults to `.data` locally and `/app/data` in Docker. Mount persistent storage at that Docker path. The supervised delivery worker runs automatically with `npm start` or `npm run dev` when forwarding is enabled; it resumes queued events after restart.

`GET /api/checkin/events/{eventId}` is authenticated: members can access their own submissions across login sessions, and the owner can inspect all events. It reports local delivery status, never assumes downstream success from hook admission, and reports database/WhatsApp status as `unknown`. The UI polls briefly and offers a manual status refresh. There is no remote completion query configured yet. The private operator CLI is `npm run events -- status EVENT_ID` or `npm run events -- retry EVENT_ID` (reconcile with OpenClaw before replaying an accepted event).

## Build and standalone Docker deployment

```sh
npm run build
npm start
```

`npm start` defaults to production, so CHECKIN_ORIGIN must be HTTPS. For a built-server localhost review, use `NODE_ENV=development npm start`. Build and restart through separate releases; do not overwrite a running release's lazy-loaded route chunks.

The Compose project xiang-checkin builds from the cloned source. Publishing an image is optional. It runs the app privately and publishes only Caddy's ports 80 and 443. Confirm those ports are free, point the checkin DNS A record at the VPS, and allow incoming TCP 80/443 before deploying. If another proxy owns the ports, integrate with it first. Preserve Caddy's certificate volumes.

The VPS does not need host-installed Node. Bootstrap configuration with the built image from apps/checkin:

```sh
docker build -t xiang-checkin:local .
docker run --rm --user "$(id -u):$(id -g)" \
  --mount type=bind,source="$PWD",target=/config \
  xiang-checkin:local node scripts/credentials.mjs setup \
  --config /config/.env --origin https://checkin.jasonxiang.com

docker compose up -d --build
docker compose ps
docker compose run --rm checkin npm run doctor
```

The setup command writes .env into the mounted host directory; save the displayed login token. Compose injects it at runtime using env_file. The Docker build excludes .env files. The image contains the startup/credential commands and JPEG decoder, with no ExifTool or Perl dependency. To rotate in Docker, repeat the mounted invocation using `rotate --config /config/.env`, then recreate the app container.

For updates, pull the repository and run `docker compose up -d --build`. Pasting only the Compose YAML into a web editor does not supply its source build context or Caddyfile. Deployment entirely from such an editor would require a published image and separately supplied configuration.

No production deployment, DNS change, or production credential change is performed by this code update.

## API and validation

All POSTs require Origin equal to CHECKIN_ORIGIN. Existing same-origin, authentication, rate-limit, no-store and abuse controls remain. Astro's automatic request-URL origin check is replaced by the explicit fixed-origin check for compatibility with HTTPS proxies. Leave Astro security.allowedDomains unset so its clientAddress resolution does not bypass the app's explicit proxy checks.

- POST /api/login: JSON `{ "token": "..." }`; sets the session cookie.
- POST /api/logout: expires the browser cookie.
- POST /api/checkin: multipart with exactly one eventType (`check_in` or `check_out`), photo (JPEG), and metadata (JSON).

Metadata is `{ capturedAt, latitude, longitude, accuracyMeters, locationTimestamp }`; timestamps are UTC ISO strings with milliseconds. Success returns `{ ok, schemaVersion, eventId, personId, personName, eventType, ...metadata, receivedAt, deliveryStatus, attempts, acceptedAt, databaseStatus, whatsappStatus }`. The browser supplies a UUID-v4 `Idempotency-Key`; exact retries return the original saved event, and conflicting reuse returns 409. Without that header, the server generates an ID, so clients should supply one for safe retries. receivedAt is authoritative server time; other values are client-supplied. No EXIF is required or parsed.

Coordinates must be finite and within geographic ranges; zero is valid. Accuracy must be positive and finite; there is no 50-meter threshold. Capture and location timestamps must be within 30 seconds of each other, no older than two minutes at server receipt and no more than one minute ahead. Keep device time automatic. The browser requests a fresh high-accuracy reading with a 15-second timeout, refreshes stale readings, and retains no capture after success/cancellation/session expiry. It caps the longest photo edge at 1920 pixels and encodes JPEG at quality 0.9.

The server verifies JPEG MIME/signature and fully decodes the image with sharp, rejecting malformed/truncated data and more than 16 megapixels. Limits remain 20 MiB per image, 21 MiB per request including streamed bodies, two concurrent processing requests, ten uploads per session per minute, and ten login attempts per IP per fifteen minutes. Proxy configuration also enforces the body cap and timeouts. Rate state is bounded and in memory; multiple app instances need a shared limiter.

Errors use `{ error: { code, message } }`: 400 malformed multipart, 401 authentication, 403 origin, 413 size, 415 format, 422 invalid photo/location/timestamps, 429 rate limits, and 503 missing configuration or busy processing.

## Privacy and verification

The live camera preview and photo bytes are temporary and never written to an image file. Validated attendance metadata (including coordinates), a request fingerprint and the delivery queue are persisted in a private SQLite database. Metadata currently remains until an operator applies a retention policy. No post-capture photo preview or exact coordinates are displayed. Camera tracks stop after capture/cancel/page exit; hiding the page cancels an active capture. Uploads are aborted on cancellation and discarded server responses are ignored. Memory becomes eligible for garbage collection; immediate secure erasure is not guaranteed.

Credentials, image bytes, request bodies and precise locations must not be captured by server, proxy or APM logging. When configured, the background delivery worker sends normalized attendance metadata to the private OpenClaw hook. Images and browser session credentials are not forwarded. No unrelated analytics are added.

```sh
npm test
npm run build
npm run test:server
npm run test:integration
npm run test:browser
```

Browser tests use Playwright with a synthetic camera stream and location, never your actual camera or position. macOS uses installed Google Chrome by default; use BROWSER_CHANNEL to select another installed Chromium channel. On Linux install the test browser with `npx playwright install chromium`. HEADED=1 shows the test browser. HTTP and browser checks start and stop isolated localhost servers with temporary credentials; existing .env is untouched.

Before release, manually verify a physical iPhone with Safari and Android phone with Chrome over HTTPS: initial permissions, rear camera, snap-and-submit without leaving the page, denied permission recovery, location retry, cancellation and login/logout. Also review the Mac webcam with real OS permissions. Automated mocks do not establish physical-device compatibility or availability of location fixes.
