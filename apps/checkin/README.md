# Private photo check-in

A separate Astro server app for `https://checkin.jasonxiang.com`. The repository root remains the static `jasonxiang.com` landing site and links here. Install and build this directory independently; do not upload its source or server build to a static `public_html` directory.

The MVP validates an original photo's capture date and GPS coordinates. It does **not** save attendance records, send notifications, or call OpenClaw. A shared token grants access to the feature; it does not establish individual user identity.

## Local setup

Use Node 24 (the repository `.nvmrc`) and install [ExifTool](https://exiftool.org/) with Perl. On macOS, `brew install exiftool`; on Debian/Ubuntu, `apt-get install libimage-exiftool-perl` in the application environment. A container must have ExifTool and Perl installed **inside** it.

```sh
cd apps/checkin
npm ci
cp .env.example .env
```

Generate a random token, its SHA-256 digest and an independent signing secret locally:

```sh
node --input-type=module <<'JS'
import { createHash, randomBytes } from 'node:crypto';
const token = randomBytes(32).toString('hex');
console.log('Login token (save privately):', token);
console.log('CHECKIN_TOKEN_SHA256=' + createHash('sha256').update(token).digest('hex'));
console.log('CHECKIN_SESSION_SECRET=' + randomBytes(32).toString('hex'));
JS
```

Paste the digest and signing secret into `.env`. Save the login token in a password manager; enter **the token**, not its digest, on the login page. Never commit or paste these values into chat. The generation command prints credentials intentionally in your local terminal; avoid shared terminal recordings.

| Variable | Purpose |
| --- | --- |
| `CHECKIN_TOKEN_SHA256` | Required 64-character hex SHA-256 digest of a random access token |
| `CHECKIN_SESSION_SECRET` | Required independent random signing secret, at least 32 bytes |
| `CHECKIN_ORIGIN` | Exact public origin; defaults to `https://checkin.jasonxiang.com`; set `http://localhost:4321` for local development |
| `EXIFTOOL_PATH` | Executable path, default `exiftool`; arguments are passed without a shell |
| `CHECKIN_TRUSTED_PROXY_IPS` | Optional comma-separated exact IPs of trusted proxies; empty means ignore forwarded IP headers |

```sh
npm run dev
```

Open exactly `http://localhost:4321` when using the example origin. Local loopback HTTP is allowed only outside production and uses a non-Secure cookie. For local HTTPS use an HTTPS reverse proxy, set `CHECKIN_ORIGIN` to that HTTPS origin, and configure the proxy to preserve that public host. Production requires HTTPS. Missing/invalid configuration produces a generic 503 page and API response.

## Build and run

```sh
npm run build
# Inject secrets and CHECKIN_ORIGIN using the runtime's environment manager.
NODE_ENV=production HOST=127.0.0.1 PORT=4321 npm start
```

Production secrets are read at runtime; `npm start` does not load `.env` automatically. For a local built-server test, use Node's `--env-file=.env` option with `dist/server/entry.mjs` and omit `NODE_ENV=production` when testing on HTTP loopback. Bind to `0.0.0.0` only when required inside a container/private network. Terminate HTTPS at a reverse proxy; cap request bodies there at 21 MiB and enforce upload/idle timeouts. Keep request bodies, response bodies, cookies and precise location fields out of proxy/APM logs. Do not cache any page or API response.

This change does not deploy, change DNS, provision Hostinger resources or configure production secrets. Hosting needs a persistent Node process plus ExifTool/Perl. The parent static site's hosting settings need no runtime change. Add DNS and HTTPS for the subdomain separately after review.

Restart the Node process for each new build. Use separate release directories when deploying so a running server can still load its original build's route chunks until it is stopped.

## Docker deployment from GitHub

The checked-in `Dockerfile`, `compose.yaml` and `Caddyfile` run this app as the separate Compose project `xiang-checkin`. The VPS builds the app image directly from its cloned source using `build: .`; publishing an image to Docker Hub or GitHub Container Registry is not required. Node, ExifTool and Perl are installed inside the app image. Only Caddy publishes ports 80 and 443; the app is reachable on the private Compose network.

After cloning this repository onto the VPS, create `apps/checkin/.env` there with the token digest, signing secret and `CHECKIN_ORIGIN=https://checkin.jasonxiang.com` as described above. Keep `.env` out of Git. The Docker build also excludes `.env` files. Point the `checkin` DNS A record to the VPS, allow TCP ports 80 and 443, and confirm those ports are not already occupied by another service before starting Caddy. If an existing reverse proxy owns either port, integrate with that proxy before deployment.

From the cloned repository's `apps/checkin` directory:

```sh
docker compose up -d --build
docker compose ps
docker compose exec checkin exiftool -ver
```

Caddy obtains and renews the HTTPS certificate automatically. Its certificate state is kept in named volumes; preserve those volumes during updates. `.env` is injected at runtime and never copied into the image.

For subsequent updates, pull the repository and run `docker compose up -d --build` again from this directory. The source build runs in a new image before the application container is replaced. Do not rebuild `dist` inside a running application container.

The Compose file needs a local checkout for `build: .` and `./Caddyfile`. Pasting only its YAML into Hostinger's Docker Manager does not supply those files. To deploy entirely from a Compose editor without a server checkout, first publish an app image and provide the Caddy configuration to that deployment. These are alternative deployment methods; do not run a second project against the same public ports.

## API and session behavior

All POSTs require an `Origin` header equal to `CHECKIN_ORIGIN`. Browser requests use same-origin cookies; no CORS access is enabled.

The app uses its own fixed-origin check instead of Astro's request-URL origin check so HTTPS termination works without trusting forwarded host headers. Leave Astro `security.allowedDomains` unset: adding it can make Astro resolve `clientAddress` from forwarded IPs before the app's explicit proxy checks. All mutation routes must continue to call `requireOrigin`.

- `POST /api/login`: JSON `{ "token": "..." }`; success sets a signed, host-only, HttpOnly, SameSite=Strict cookie for seven days (Secure on HTTPS).
- `POST /api/logout`: expires that browser's cookie. Sessions are stateless: a copied cookie remains valid until expiry or token/signing-secret rotation. Rotating either configured credential invalidates every session.
- `POST /api/checkin`: authenticated `multipart/form-data` with exactly one `photo` and one `eventType` (`check_in` or `check_out`). A successful response is `{ ok, eventType, captureTime, timezoneOffset, latitude, longitude, receivedAt }`.

Errors use `{ "error": { "code": "...", "message": "..." } }`. Statuses are 400 for malformed input, 401 for authentication failure, 403 for wrong/missing origin, 413 for size limits, 415 for unsupported/mismatched formats, 422 for missing/invalid metadata, 429 for rate limits and 503 for missing configuration, unavailable/timed-out parser or busy processing. Unsupported HTTP methods are handled by Astro.

Photos are limited to 20 MiB each and 21 MiB for the complete multipart request, with streaming limits even when Content-Length is absent. JPEG and HEIC/HEIF signatures must agree with any specific MIME type; empty or generic MIME types are accepted only when the signature is supported. ExifTool independently confirms the format. At most two uploads process at once; additional requests receive 503 with Retry-After. Login attempts are limited to ten per IP per fifteen minutes and uploads to ten per session per minute.

Rate-limit state is bounded and in memory. Restarting the process resets limits; multiple instances need a shared limiter before scaling. Behind a proxy, configure its exact IP and ensure it appends/sanitizes `X-Forwarded-For`; the app walks trusted hops from right to left. Without this configuration, visitors may share the proxy's login limit. The adapter itself must also be behind a correctly configured trusted proxy, and the backend port must not be publicly reachable.

## Metadata and privacy

- Prefer valid `DateTimeOriginal`, falling back to embedded `CreateDate`; never use upload time or filesystem dates. Validate calendar values and timezone offsets.
- Preserve capture wall-clock time with the recorded offset. Missing offset returns an ISO-style local datetime and `timezoneOffset: null`; never invent UTC or convert it using the server's timezone.
- Require numeric GPS latitude/longitude, valid hemisphere references and valid ranges. Zero coordinates are accepted. Accuracy and altitude are not required or used to gate submissions.
- No capture-age limit or authenticity guarantee: uploaded metadata is editable and an older photo can pass.
- No image, raw EXIF or validation event is written to disk or a database. Images go to ExifTool on stdin, and only selected tags return. Subprocess output is bounded to 32 KiB and processing to ten seconds. Stderr is drained without logging. Image buffers and selected tags become eligible for garbage collection after each request; this is not a guarantee of immediate secure memory erasure.
- The browser sends the file unchanged by this app. It does not display an image preview or exact coordinates. The selected coordinates are present in the authenticated JSON response, held temporarily by the browser.

The native file input requests the rear camera, but browsers can show a picker, transcode files, or remove metadata. The server always validates the actual received file. If metadata is missing, enable Camera location tagging and upload a newly taken original from the native Camera app. No browser location permission is requested.

## Verification

```sh
npm test
EXIFTOOL_PATH=/absolute/path/to/exiftool npm test
npm run build
EXIFTOOL_PATH=/absolute/path/to/exiftool npm run test:server
```

Unit and handler tests run without external services. Real JPEG/HEIC integration tests use the committed synthetic fixtures and run when ExifTool is available (otherwise explicitly skipped). ExifTool is required in production. Tests cover authentication/session rotation, limits, malformed requests, calendar/timezone validation, GPS hemisphere/ranges, missing accuracy, subprocess failure/timeout and supported file signatures.

`test:server` requires a completed build, ExifTool and permission to bind localhost. It starts and stops a temporary built-server process with random test-only credentials, then checks real HTTP login, cookies, JPEG/HEIC uploads, failure responses, the adapter's streamed body limit and logout.

Before release, test on a physical iPhone with Safari and an Android phone with Chrome: camera versus picker behavior, original JPEG/HEIC uploads, missing location metadata, cancel/retry, reselecting the same photo, login/logout and session expiry. Desktop automation cannot verify native mobile camera behavior. Verify production proxy 413 responses and trusted client IP handling after deploying.

OpenClaw integration and persistent check-in records are deferred; no hook URLs, tokens, user-recipient mappings or outbound webhook code are included.
