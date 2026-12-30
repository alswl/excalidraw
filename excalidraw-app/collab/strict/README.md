# Strict room observation

This slice joins an already provisioned synthetic strict room through the app's collaboration lifecycle. The app accepts a one-shot admission provider. The loopback Vite entry can take that admission from `window.__EXCALIDRAW_STRICT_ADMISSION__` before startup and removes it immediately. The declaration is available only in development on loopback. Admission contains `room`, `epoch`, `target`, the named target's `bearer`, and the room `key`. The page needs the `read` and `attest` scopes and a same-origin coordinator route. The fixture operator and Agent credentials stay outside the page. The relay's legacy room link and file storage are separate.

The adapter reads and authenticates the head before projecting it into the editor. The source document stays as authenticated text. The projection uses editor indices derived from the source order and retains the original element versions. This slice handles ordinary nodes, text, arrows and embedded PNGs. It checks the applied editor records and original PNG bytes before reporting the exact Agent commit. A head that advances before attestation remains unresolved. Application evidence covers editor state and verified resources. Screen rendering is verified separately.

This slice does not send browser edits. Leaving clears the room scene, files and history and stops observation. A strict failure does not open a legacy room.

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

The Node 26 option lets Vitest use jsdom's Web Storage. The integration suite mounts the real app, bridges its same-origin requests to the Go loopback listener, and uses Node Web Crypto. It stubs the raster decoder and checks bytes in the editor's actual file cache. Native browser image decode, screen rendering and browser label writeback require separate runs.
