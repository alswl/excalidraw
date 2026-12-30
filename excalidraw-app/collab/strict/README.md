# Strict room observation and label editing

This slice joins an already provisioned synthetic strict room through the app's collaboration lifecycle. The app accepts a one-shot admission provider. The loopback Vite entry can take that admission from `window.__EXCALIDRAW_STRICT_ADMISSION__` before startup and removes it immediately. The declaration is available only in development on loopback. Admission contains `room`, `epoch`, `target`, the named target's `bearer`, and the room `key`. The page needs the `read` and `attest` scopes and a same-origin coordinator route. Label saves also require an explicit `write` grant. The fixture operator and Agent credentials stay outside the page. The relay's legacy room link and file storage are separate.

The adapter reads and authenticates the head before projecting it into the editor. The source document stays as authenticated text. The projection uses editor indices derived from the source order and retains the original element versions. This slice handles ordinary nodes, text, arrows and embedded PNGs. It checks the applied editor records, the supported canvas background color and the original PNG bytes before reporting the exact Agent commit. A head that advances before attestation remains unresolved. Application evidence covers editor state and verified resources. Screen rendering is verified separately.

The existing editor text submit can save a nonempty label on an existing unrotated, ungrouped, unframed rectangle, diamond or ellipse. The label must fit its existing container. The adapter keeps the authenticated edit-start head, requests a named-target write ticket for that exact head, and submits a CAS candidate. It replaces only the known label fields and keeps the original JSON for everything else, including opaque fields on the label, bindings and files. The browser verifies the receipt against the candidate and reprojects the authenticated room head. Other editor operations do not write to the room in this slice.

If the authenticated writer head advances before the first PUT, or Go returns HTTP 409 `HEAD_MOVED` for that PUT, one rebase is allowed. The original label, its container and its incident arrow records must match the edit-start records. This includes their versions and the original JSON. The same label patch, request ID, digest and element version metadata are applied to the newer raw scene. A new ticket and sealed candidate are used for that head. An additional move, a changed dependency, or a rejected or expired authorization ends the write. A second label submitted during a write is declined explicitly and the editor restores the last verified projection. A lost or invalid reply triggers a read-only lookup in the original writer namespace. While its result remains unknown, the adapter reports the request ID, blocks writes, and checks that same request on subsequent verified polls.

After initialization, a temporary transport failure keeps the last verified scene and files. Recovery requires a fresh authenticated head. Authorization and integrity failures close the session. A failed attestation is never resent from the cached scene. A page address change or leave stops the strict session and clears the scene, files and history. The adapter checks the original address immediately before every request, including when the address has changed and the navigation event has yet to run. A new fragment does not open another room from the active strict page. A write already accepted by the coordinator can retain its original outcome.

The tab stores one random pending label request ID in session storage before attempting the PUT. If the tab cannot reserve that ID, the write is declined. Reload without a new admission displays the ID with the existing error dialog and makes no room requests. A fresh writer admission can authenticate the same request's saved outcome by GET. A verified decision clears the record. The tab stores no authorization, ticket, canvas, or file data for recovery, and recovery never repeats the PUT.

## Local production artifact

Build with the existing cached toolchain and `VITE_APP_ENABLE_STRICT_LOOPBACK_ADMISSION=true yarn build:app:docker` for a local production check. Only the exact `/strict-room` entry on `127.0.0.1`, `localhost` or `[::1]` opts in. Serve the built index on that path from an isolated loopback origin. Keep the ordinary app on its existing path. A controlled strict page fails before admission when a service worker already controls it.

Before mounting the strict App, the browser sends one same-origin JSON `POST /strict-room/admission` with body `{}`. The fixture proxy uses a short-lived one-use identity and chooses the room, epoch, target and role on the server. A short-lived HttpOnly SameSite cookie can carry the test identity. The proxy issues the named Go grant with its server-side operator credential. Return HTTP 200, `Content-Type: application/json`, `Cache-Control: no-store` and exactly these fields:

```text
{version:1, room, epoch, target, bearer, key, read:true, attest:boolean, write:boolean}
```

The browser accepts at most 2 KiB in three seconds and rejects redirects. Grant expiry and revocation remain Go decisions. The response stays in memory. A reader with both optional scopes set to false makes no writes or application reports. Recovery requires a new grant for the same writer and epoch. Reload without admission shows the original pending ID if present and makes no room requests. This fixture has no production identity issuer.

## Loopback verification

Use a clean Go product checkout at `a9638db00db82db52bbb063cb0d7776e1adc5545`. From the frontend root, set `go_product` to that checkout and `evidence` to a private temporary directory.

```sh
ASDF_GOLANG_VERSION=1.26.11 go -C "$go_product" build \
  -ldflags '-X github.com/alswl/excalidraw-room-go/pkg/version.Commit=a9638db00db82db52bbb063cb0d7776e1adc5545' \
  -o "$evidence/cli" ./cmd/excalidraw-cli
ASDF_GOLANG_VERSION=1.26.11 go -C "$go_product" build \
  -o "$evidence/coordinator" "$PWD/excalidraw-app/tests/fixtures/strict-loopback.go"
NODE_OPTIONS=--no-experimental-webstorage \
  STRICT_GO_CLI_BIN="$evidence/cli" STRICT_GO_SERVER_BIN="$evidence/coordinator" \
  yarn test:app --run excalidraw-app/tests/strictCollab.test.tsx excalidraw-app/tests/collab.test.tsx
yarn test:typecheck
```

The Node 26 option lets Vitest use jsdom's Web Storage. The integration suite mounts the real app, bridges its same-origin requests to the Go loopback listener, and uses Node Web Crypto. It stubs the raster decoder and checks bytes in the editor's actual file cache. The suite also edits the real textarea, checks the original PNG with the Go CLI, drops a successful write reply, and gates stale and cancelled writes. Native browser image decode, painting, and browser-engine execution of these protection paths require a separate run.
