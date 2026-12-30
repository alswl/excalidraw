import { randomBytes, webcrypto } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify, transferableAbortController } from "node:util";
import { act, render, waitFor } from "@excalidraw/excalidraw/tests/test-utils";
import { afterEach, expect, test, vi } from "vitest";

import ExcalidrawApp from "../App";
import { appJotaiStore } from "../app-jotai";
import { collabAPIAtom } from "../collab/Collab";
import type { StrictAdmission } from "../collab/strict/protocol";

const run = promisify(execFile);
const actualFetch = globalThis.fetch;
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAAAAACcgYFdAAAAEUlEQVR4nGNg4GVgF2HgkwYAAQ4AUk1OUloAAAAASUVORK5CYII=";

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

test("explicit strict mode refuses an absent grant without joining a legacy link", async () => {
  window.history.replaceState({}, "", "/#room=old-room,abcdefghijklmnopqrstuv");
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  const { findByText, unmount } = await render(
    <ExcalidrawApp takeStrictAdmission={() => undefined} />,
  );
  try {
    await findByText("Strict room admission is unavailable.");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(window.h.elements).toHaveLength(0);
  } finally {
    unmount();
  }
});

const cli = process.env.STRICT_GO_CLI_BIN;
const coordinator = process.env.STRICT_GO_SERVER_BIN;

test.skipIf(!cli || !coordinator)(
  "the mounted App observes a pinned Go move and the CLI verifies exact-head PNG evidence",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "strict-browser-"));
    const operator = randomBytes(32).toString("base64url");
    const operatorFile = join(dir, "operator");
    const publicDir = join(dir, "public");
    await mkdir(publicDir);
    await writeFile(operatorFile, operator, { mode: 0o600 });
    const server = spawn(coordinator!, [], {
      env: {
        ...process.env,
        AGENT_ROOM_CREATE_TOKEN_FILE: operatorFile,
        PUBLIC_DIR: publicDir,
      },
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      const lines = createInterface({ input: server.stdout });
      const [origin] =
        (await lines[Symbol.asyncIterator]().next()).value?.match(
          /^http:\/\/127\.0\.0\.1:\d+$/,
        ) ?? [];
      lines.close();
      expect(origin).toBeTruthy();
      const privatePath = await actualFetch(origin + "/operator");
      expect(privatePath.status).toBe(404);
      await privatePath.body?.cancel();
      const command = async (...args: string[]) => {
        const { stdout } = await run(cli!, args, { timeout: 8000 });
        const json = JSON.parse(stdout);
        // Record only product version and public result fields.
        console.info(
          "Go CLI",
          args.slice(0, 2).join(" "),
          "exit=0",
          json.code,
          json.commit ?? json.confirmation ?? "",
        );
        return json;
      };
      expect((await command("version")).commit).toBe(
        "a9638db00db82db52bbb063cb0d7776e1adc5545",
      );
      const inviteFile = join(dir, "invite");
      const seed = join(dir, "seed.excalidraw");
      await writeFile(
        seed,
        JSON.stringify({
          type: "excalidraw",
          version: 2,
          elements: [
            {
              id: "original-image",
              type: "image",
              fileId: "original-png",
              status: "saved",
              x: 20,
              y: 150,
              width: 60,
              height: 90,
              version: 1,
              versionNonce: 12,
              futureField: { untouched: true },
            },
          ],
          files: {
            "original-png": {
              id: "original-png",
              mimeType: "image/png",
              dataURL: `data:image/png;base64,${png}`,
            },
          },
          appState: {},
        }),
      );
      await command(
        "room",
        "create",
        "--server",
        origin,
        "--create-token-file",
        operatorFile,
        "--invite-out",
        inviteFile,
        "--seed",
        seed,
      );
      const { room, epoch, key } = JSON.parse(
        await readFile(inviteFile, "utf-8"),
      );
      const auth = ["--server", origin, "--invite-file", inviteFile];
      const input = join(dir, "batch.json");
      await writeFile(
        input,
        JSON.stringify({
          protocol: 1,
          id: "strict-fixture-draw",
          ops: [
            {
              op: "rectangle",
              id: "source",
              x: 10,
              y: 20,
              width: 120,
              height: 60,
            },
            {
              op: "rectangle",
              id: "end",
              x: 300,
              y: 20,
              width: 120,
              height: 60,
            },
            { op: "text", id: "label", text: "Source", container: "source" },
            { op: "arrow", id: "edge", start: "source", end: "end" },
          ],
        }),
      );
      const draw = await command(
        "scene",
        "apply",
        ...auth,
        "--input",
        input,
        "--confirm",
        "room",
      );
      const { source, label, edge, end } = draw.change.ids;
      const before = await command("scene", "list", ...auth);

      const target = "frontend-test";
      const endpoint = `/agent/v1/rooms/${room}/browser/${target}`;
      const grant = await actualFetch(origin + endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${operator}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          epoch,
          ttl_seconds: 60,
          read: true,
          attest: true,
        }),
      });
      expect(grant.status).toBe(201);
      const { token: bearer } = await grant.json();
      let admission: StrictAdmission | undefined = {
        room,
        epoch,
        key,
        bearer,
        target,
      };
      vi.stubGlobal("crypto", webcrypto);
      // jsdom has no raster decoder. Verify the bytes passed to the browser's
      // decoder and assert the app's actual file cache separately below.
      const decode = vi.fn(async () => ({ close() {} }));
      vi.stubGlobal("createImageBitmap", decode);
      const traffic: string[] = [];
      let releaseStaleProof: () => void = () => {};
      const staleProofGate = new Promise<void>((resolve) => {
        releaseStaleProof = resolve;
      });
      const staleProof = "PUT /applications/strict-fixture-superseded";
      let staleProofStatus: number | undefined;
      vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
        expect(path.startsWith(`${endpoint}/`)).toBe(true);
        expect(new Headers(init.headers).get("Authorization")).toBe(
          `Bearer ${bearer}`,
        );
        const request = `${init.method} ${path.slice(endpoint.length)}`;
        traffic.push(request);
        if (request === staleProof) {
          await staleProofGate;
        }
        const controller = transferableAbortController();
        if (init.signal?.aborted) {
          controller.abort();
        } else {
          init.signal?.addEventListener("abort", () => controller.abort(), {
            once: true,
          });
        }
        const result = await actualFetch(origin + path, {
          ...init,
          signal: controller.signal,
        });
        if (request === staleProof) {
          staleProofStatus = result.status;
        }
        return result;
      });
      const view = await render(
        <ExcalidrawApp
          takeStrictAdmission={() => {
            const value = admission;
            admission = undefined;
            return value;
          }}
        />,
      );
      try {
        await waitFor(
          () => {
            if (window.collab.state.errorMessage) {
              throw new Error(window.collab.state.errorMessage);
            }
            expect(
              window.h.elements.some((element) => element.id === edge),
            ).toBe(true);
          },
          {
            onTimeout: (error) =>
              new Error(`${error.message} (requests: ${traffic.join(", ")})`),
          },
        );
        await writeFile(
          input,
          JSON.stringify({
            protocol: 1,
            id: "strict-fixture-move",
            expect: before.tokens,
            ops: [{ op: "move", id: source, x: 90, y: 20 }],
          }),
        );
        const moved = await command(
          "scene",
          "apply",
          ...auth,
          "--input",
          input,
          "--confirm",
          "browser",
          "--browser-target",
          target,
          "--timeout",
          "8s",
        );
        expect(moved.confirmation).toBe("browser");
        expect(moved.browser_confirmation).toMatchObject({
          state: "confirmed",
          assets: "ready",
        });
        expect(window.h.elements.find(({ id }) => id === source)?.x).toBe(90);
        expect(window.h.elements.find(({ id }) => id === label)).toMatchObject({
          text: "Source",
          containerId: source,
        });
        expect(window.h.elements.find(({ id }) => id === edge)).toMatchObject({
          startBinding: { elementId: source },
          endBinding: { elementId: end },
        });
        expect(
          window.h.app.files["original-png" as keyof typeof window.h.app.files]
            .dataURL,
        ).toBe(`data:image/png;base64,${png}`);
        expect(decode).toHaveBeenCalled();
        const after = await command("scene", "list", ...auth);
        expect(
          after.document.elements.find(
            ({ id }: { id: string }) => id === "original-image",
          ),
        ).toEqual(
          before.document.elements.find(
            ({ id }: { id: string }) => id === "original-image",
          ),
        );
        expect(after.document.files).toEqual(before.document.files);

        const appendNode = async (id: string, x: number) => {
          await writeFile(
            input,
            JSON.stringify({
              protocol: 1,
              id,
              ops: [
                {
                  op: "rectangle",
                  id: "extra",
                  x,
                  y: 300,
                  width: 30,
                  height: 30,
                },
              ],
            }),
          );
          return command(
            "scene",
            "apply",
            ...auth,
            "--input",
            input,
            "--confirm",
            "room",
          );
        };
        await appendNode("strict-fixture-superseded", 100);
        await waitFor(() => expect(traffic).toContain(staleProof));
        const latest = await appendNode("strict-fixture-latest", 180);
        releaseStaleProof();
        await waitFor(() => {
          expect(staleProofStatus).toBe(409);
          expect(
            window.h.elements.some(({ id }) => id === latest.change.ids.extra),
          ).toBe(true);
        });
        const staleStatus = await run(
          cli!,
          [
            "request",
            "status",
            ...auth,
            "--id",
            "strict-fixture-superseded",
            "--browser-target",
            target,
            "--timeout",
            "100ms",
          ],
          { timeout: 3000 },
        ).then(
          () => {
            throw new Error("The superseded head unexpectedly confirmed.");
          },
          (error: { code: number; stdout: string }) => error,
        );
        expect(staleStatus.code).toBe(6);
        expect(JSON.parse(staleStatus.stdout)).toMatchObject({
          code: "UNCONFIRMED",
          confirmation: "room",
        });
        console.info(
          "Go CLI request status exit=6 UNCONFIRMED; superseded evidence HTTP 409",
        );

        act(() => appJotaiStore.get(collabAPIAtom)!.stopCollaboration());
        await waitFor(() => expect(window.h.elements).toHaveLength(0));
        expect(window.h.app.files).toEqual({});
        const count = traffic.length;
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(traffic).toHaveLength(count);
        expect(
          traffic.filter((r) => r === "PUT /applications/strict-fixture-move"),
        ).toHaveLength(1);
      } finally {
        releaseStaleProof();
        view.unmount();
      }
      const beforeWrongKey = traffic.length;
      const rejected = await render(
        <ExcalidrawApp
          takeStrictAdmission={() => ({
            room,
            epoch,
            bearer,
            target,
            key: randomBytes(16).toString("base64url"),
          })}
        />,
      );
      try {
        await rejected.findByText("Strict room head authentication failed.");
        expect(window.h.elements).toHaveLength(0);
        expect(window.h.app.files).toEqual({});
        expect(traffic.slice(beforeWrongKey)).toEqual(["GET /head"]);
      } finally {
        rejected.unmount();
      }
    } finally {
      server.kill();
      await rm(dir, { recursive: true, force: true });
    }
  },
  20_000,
);
