import { createHash, randomBytes, webcrypto } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify, transferableAbortController } from "node:util";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@excalidraw/excalidraw/tests/test-utils";
import { openConfirmModal } from "@excalidraw/excalidraw/components/OverwriteConfirm/OverwriteConfirmState";
import * as filesystem from "@excalidraw/excalidraw/data/filesystem";
import type {
  ExcalidrawTextElement,
  FileId,
} from "@excalidraw/excalidraw/element/types";
import type {
  DataURL,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";
import { resolvablePromise } from "@excalidraw/excalidraw/utils";
import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { Keyboard, Pointer } from "@excalidraw/excalidraw/tests/helpers/ui";
import { afterEach, expect, test, vi } from "vitest";

import ExcalidrawApp from "../App";
import type { StrictAdmission } from "../collab/strict/protocol";
import {
  StrictError,
  StrictProtocol,
  strictWorkerNotice,
} from "../collab/strict/protocol";
import * as storage from "../data/config";
import { StrictSession } from "../collab/strict/session";
import { strictRoomStatusAtom } from "../collab/Collab";
import { appJotaiStore } from "../app-jotai";
import { planLabel } from "../collab/strict/label";
import {
  clearPendingLabel,
  pendingLabelNotice,
  readPendingLabel,
} from "../collab/strict/pendingLabel";

const run = promisify(execFile);
const actualFetch = globalThis.fetch;
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAAAAACcgYFdAAAAEUlEQVR4nGNg4GVgF2HgkwYAAQ4AUk1OUloAAAAASUVORK5CYII=";

afterEach(() => {
  const pending = readPendingLabel();
  if (pending) {
    clearPendingLabel(pending);
  }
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

const openShare = async (view: Awaited<ReturnType<typeof render>>) => {
  fireEvent.keyDown(window, { key: "/", ctrlKey: true, metaKey: true });
  const search = await view.findByPlaceholderText(/search/i);
  fireEvent.change(search, { target: { value: "Share" } });
  fireEvent.click(await view.findByText("Share", { exact: true }));
};

const getInactiveShare = async (
  view: Awaited<ReturnType<typeof render>>,
  status: string,
  note: string,
) => {
  const dialog = (await view.findByText(status)).closest<HTMLElement>(
    ".Dialog",
  )!;
  const panel = within(dialog);
  expect(panel.getByRole("status")).toHaveTextContent(status);
  expect(panel.getByText(note)).toBeVisible();
  expect(panel.queryByRole("button", { name: "Start session" })).toBeNull();
  expect(panel.queryByRole("button", { name: "Export to Link" })).toBeNull();
  expect(panel.queryByRole("button", { name: "Copy link" })).toBeNull();
  expect(panel.queryByRole("button", { name: "Stop session" })).toBeNull();
  return panel.getByRole("button", { name: "Close" });
};

test("denied loopback Share offers Close with the usual modal focus and Escape", async () => {
  window.history.replaceState({}, "", "/strict-room");
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  const view = await render(
    <ExcalidrawApp
      strictLoopback
      takeStrictAdmission={() => {
        throw new StrictError("Strict room admission is unavailable.");
      }}
    />,
  );
  try {
    const error = await view.findByText(
      "Strict room admission is unavailable.",
    );
    fireEvent.keyDown(error, { key: "Escape" });
    const opener = view.getByTitle("Live collaboration...");
    const checkShare = async () => {
      opener.focus();
      fireEvent.click(opener);
      const close = await getInactiveShare(
        view,
        "Strict room access unavailable",
        "Use the trusted local entry for fresh admission.",
      );
      await waitFor(() => expect(close).toHaveFocus());
      return close;
    };

    fireEvent.click(await checkShare());
    expect(view.queryByText("Strict room access unavailable")).toBeNull();
    expect(opener).toHaveFocus();

    opener.focus();
    fireEvent.click(opener);
    expect(view.getByText("Strict room access unavailable")).toBeVisible();
    expect(view.getByRole("button", { name: "Close" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(view.queryByText("Strict room access unavailable")).toBeNull();
    expect(opener).toHaveFocus();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/strict-room");
  } finally {
    view.unmount();
  }
});

test.each(["command", "JSON export", "overwrite confirmation"] as const)(
  "strict %s never hands the scene or PNG to cloud transport",
  async (entry) => {
    const bytes = vi.fn();
    const files = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("fetch", fetch);
    const backend = vi.spyOn(storage, "getStorageBackend").mockResolvedValue({
      saveSceneForMigration: bytes,
      saveFilesToStorageBackend: files,
    } as unknown as Awaited<ReturnType<typeof storage.getStorageBackend>>);
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const disk = vi.spyOn(filesystem, "fileSave").mockResolvedValue(null);
    const view = await render(
      <ExcalidrawApp takeStrictAdmission={() => undefined} />,
    );
    try {
      fireEvent.keyDown(
        await view.findByText("Strict room admission is unavailable."),
        { key: "Escape" },
      );
      const id = "local-fixture-png" as FileId;
      API.updateScene({
        elements: [
          API.createElement({
            type: "image",
            fileId: id,
            width: 80,
            height: 80,
          }),
        ],
      });
      act(() =>
        window.h.app.addFiles([
          {
            id,
            mimeType: "image/png",
            dataURL: `data:image/png;base64,${png}` as DataURL,
            created: 1,
          },
        ]),
      );
      if (entry === "command") {
        fireEvent.keyDown(window, { key: "/", ctrlKey: true, metaKey: true });
        fireEvent.change(await view.findByPlaceholderText(/search/i), {
          target: { value: "Export to Excalidraw+" },
        });
        fireEvent.click(
          await view.findByText("Export to Excalidraw+", { exact: true }),
        );
      } else if (entry === "JSON export") {
        API.setAppState({ openDialog: { name: "jsonExport" } });
        fireEvent.click(
          await view.findByRole("button", { name: "Save to file" }),
        );
        await waitFor(() => expect(disk).toHaveBeenCalled());
        API.setAppState({ openDialog: { name: "jsonExport" } });
        fireEvent.click(await view.findByRole("button", { name: /^Export$/ }));
      } else {
        act(() => {
          void openConfirmModal({
            title: "Fixture",
            description: "Fixture",
            actionLabel: "Continue",
            color: "warning",
          });
        });
        fireEvent.click(
          await view.findByRole("button", { name: "Export to Excalidraw+" }),
        );
      }
      await waitFor(() => {
        expect(
          bytes.mock.calls.length ||
            view.queryByText(
              /Cloud export is unavailable|Couldn't export to Excalidraw/,
            ),
        ).toBeTruthy();
      });
      expect(bytes).not.toHaveBeenCalled();
      expect(files).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally {
      if (entry === "overwrite confirmation") {
        const button = view.queryByRole("button", { name: "Continue" });
        if (button) {
          fireEvent.click(button);
        }
      }
      view.unmount();
      disk.mockRestore();
      open.mockRestore();
      backend.mockRestore();
    }
  },
);

test("a definite HEAD_MOVED does not leave a recovery lock during the re-read", async () => {
  const raw = JSON.stringify({
    elements: [
      {
        id: "node",
        type: "rectangle",
        x: 0,
        y: 0,
        width: 80,
        height: 40,
        version: 1,
        versionNonce: 10,
        boundElements: [{ id: "label", type: "text" }],
      },
      {
        id: "label",
        type: "text",
        containerId: "node",
        text: "Old",
        originalText: "Old",
        version: 1,
        versionNonce: 11,
        fontSize: 20,
      },
    ],
  });
  const [container, original] = JSON.parse(raw).elements;
  const head = { raw, revision: 1, proposal: "base", provenance: undefined };
  const id = "12345678-1234-1234-1234-123456789abc";
  const retryHead = resolvablePromise<never>();
  const protocol = {
    createLabelIntent: vi.fn(async () => ({ id })),
    readWriteHead: vi
      .fn()
      .mockResolvedValueOnce({ ...head, expiresAt: Date.now() + 30000 })
      .mockReturnValueOnce(retryHead),
    prepareLabel: vi.fn(async () => ({ commit: { id } })),
    submitLabel: vi.fn(async () => "head_moved"),
  };
  const session = new StrictSession(
    protocol as unknown as StrictProtocol,
    {
      getSceneElementsIncludingDeleted: () => [container, original],
    } as unknown as ExcalidrawImperativeAPI,
    vi.fn(),
    vi.fn(),
    vi.fn(),
    () => true,
    vi.fn(),
  );
  // eslint-disable-next-line dot-notation
  const saving = session["saveLabel"](head, {
    ...original,
    text: "New",
    originalText: "New",
    x: 10,
    y: 10,
    width: 50,
    height: 20,
  } as ExcalidrawTextElement);
  await waitFor(() => expect(protocol.readWriteHead).toHaveBeenCalledTimes(2));
  const stored = readPendingLabel();
  const stopped = session.stop();
  retryHead.reject(new DOMException("Fixture ended", "AbortError"));
  await saving;
  expect({ stored, stopped, remaining: readPendingLabel() }).toEqual({
    stored: null,
    stopped: null,
    remaining: null,
  });
});

test.each([
  ["main menu", "Stop"],
  ["command palette", "Stop"],
  ["main menu", "Close"],
  ["command palette", "Escape"],
  ["main menu", "overlay"],
  ["command palette", "mobile Close"],
  ["main menu", "Enter"],
  ["command palette", "Space"],
] as const)(
  "strict Share returns focus from the %s after %s",
  async (entry, action) => {
    window.history.replaceState({}, "", "/strict-room");
    vi.stubGlobal("crypto", webcrypto);
    const readHead = vi
      .spyOn(StrictProtocol.prototype, "readHead")
      .mockResolvedValue({
        raw: JSON.stringify({ type: "excalidraw", elements: [], files: {} }),
        revision: 1,
        proposal: "fixture",
        provenance: undefined,
      });
    const viewport =
      action === "mobile Close"
        ? [
            vi.spyOn(document.body, "clientWidth", "get").mockReturnValue(390),
            vi.spyOn(document.body, "clientHeight", "get").mockReturnValue(700),
          ]
        : [];
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const view = await render(
      <ExcalidrawApp
        strictLoopback
        takeStrictAdmission={() => ({
          room: "1".repeat(20),
          epoch: "2".repeat(20),
          target: "focus-fixture",
          bearer: "a".repeat(43),
          key: Buffer.alloc(16).toString("base64url"),
          attest: false,
          write: false,
        })}
      />,
    );
    try {
      if (action === "mobile Close") {
        fireEvent.resize(window);
      }
      await waitFor(() =>
        expect(appJotaiStore.get(strictRoomStatusAtom)).toBe("active"),
      );
      const menu = view.getByTestId("main-menu-trigger");
      if (action === "Close") {
        act(() => window.collab.stopCollaboration());
      }
      if (action === "Enter" || action === "Space") {
        const label = API.createElement({
          type: "text",
          text: "Existing label",
        });
        API.updateScene({ elements: [label] });
        API.setAppState({ selectedElementIds: { [label.id]: true } });
      }
      let transient: HTMLElement;
      if (entry === "main menu") {
        fireEvent.click(menu);
        transient = await view.findByTestId("collab-button");
        transient.focus();
        fireEvent.click(transient, { detail: 0 });
      } else {
        fireEvent.keyDown(window, { key: "/", ctrlKey: true, metaKey: true });
        transient = await view.findByPlaceholderText(/search/i);
        transient.focus();
        fireEvent.change(transient, { target: { value: "Share" } });
        fireEvent.click(await view.findByText("Share", { exact: true }), {
          detail: 0,
        });
      }
      const dialog = await view.findByRole("dialog", {
        name: "Live collaboration",
      });
      const panel = within(dialog);
      expect(transient).not.toBeInTheDocument();
      if (action === "Close" || action === "mobile Close") {
        fireEvent.click(panel.getByRole("button", { name: "Close" }), {
          detail: 0,
        });
      } else if (action === "Escape") {
        const stop = panel.getByRole("button", { name: "Stop session" });
        stop.focus();
        fireEvent.keyDown(stop, { key: "Escape" });
      } else if (action === "overlay") {
        fireEvent.click(dialog.querySelector(".Modal__background")!);
      } else {
        const stop = panel.getByRole("button", { name: "Stop session" });
        stop.focus();
        if (action === "Enter" || action === "Space") {
          const key = action === "Space" ? " " : action;
          const flags = { key, code: action, bubbles: true, cancelable: true };
          const down = new KeyboardEvent("keydown", flags);
          expect(fireEvent(stop, down)).toBe(true);
          expect(stop).toHaveFocus();
          expect(window.h.app.state.editingTextElement).toBeNull();
          const up = new KeyboardEvent("keyup", flags);
          const globalKeyup = vi.fn();
          document.addEventListener("keyup", globalKeyup);
          try {
            expect(fireEvent(stop, up)).toBe(true);
            expect(globalKeyup).not.toHaveBeenCalled();
          } finally {
            document.removeEventListener("keyup", globalKeyup);
          }
        }
        fireEvent.click(stop, { detail: 0 });
      }
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(menu).toHaveFocus();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      readHead.mockRestore();
      viewport.forEach((dimension) => dimension.mockRestore());
    }
  },
);

test("activation keys still reach the canvas outside Share", async () => {
  const view = await render(<ExcalidrawApp />);
  try {
    const label = API.createElement({ type: "text", text: "Canvas label" });
    API.updateScene({ elements: [label] });
    API.setAppState({ selectedElementIds: { [label.id]: true } });
    const canvas = view.container.querySelector<HTMLElement>(
      ".excalidraw-container",
    )!;
    canvas.focus();
    expect(fireEvent.keyDown(canvas, { key: " ", code: "Space" })).toBe(false);
    fireEvent.keyUp(canvas, { key: " ", code: "Space" });
    expect(fireEvent.keyDown(canvas, { key: "Enter", code: "Enter" })).toBe(
      false,
    );
    expect(window.h.state.editingTextElement?.id).toBe(label.id);
  } finally {
    view.unmount();
  }
});

test("ordinary and legacy Share keep their existing controls", async () => {
  const view = await render(<ExcalidrawApp />);
  try {
    await openShare(view);
    const panel = within(await view.findByRole("dialog"));
    expect(panel.getByRole("button", { name: "Start session" })).toBeEnabled();
    expect(panel.getByRole("button", { name: "Export to Link" })).toBeEnabled();
    expect(panel.queryByRole("status")).toBeNull();

    act(() =>
      window.collab.setActiveRoomLink("http://localhost/#room=legacy-fixture"),
    );
    expect(panel.getByRole("button", { name: "Stop session" })).toBeEnabled();
    expect(panel.getByRole("button", { name: "Copy link" })).toBeEnabled();
    expect(panel.queryByText("Strict room active")).toBeNull();
  } finally {
    act(() => window.collab.setActiveRoomLink(null));
    view.unmount();
  }
});

test("editing a label preserves raw unknown fields and resources", () => {
  const raw = `{"elements":[{"id":"node","type":"rectangle","x":0,"y":0,"width":80,"height":40,"version":1,"versionNonce":10,"boundElements":[{"id":"label","type":"text"}]}, {"id":"label","type":"text","containerId":"node","text":"Old","originalText":"Old","version":1,"versionNonce":11,"fontSize":20,"unknown":{"exact":9007199254740993,"escaped":"a\\"{b}"}}],"files":{"p":{"future":9007199254740995}},"extension":[9007199254740997]}`;
  const [container, previous] = JSON.parse(raw).elements;
  const plan = planLabel(
    raw,
    "label",
    {
      ...previous,
      text: "New",
      originalText: "New",
      x: 10,
      y: 10,
      width: 50,
      height: 20,
    },
    container,
  )!;
  const output = plan.apply();
  expect(output).toContain('"exact":9007199254740993');
  expect(output).toContain('"files":{"p":{"future":9007199254740995}}');
  expect(output).toContain('"extension":[9007199254740997]');
  expect(JSON.parse(output!).elements[0]).toEqual(container);
  expect(JSON.parse(output!).elements[1]).toMatchObject({
    text: "New",
    originalText: "New",
    containerId: "node",
    version: 2,
    unknown: previous.unknown,
  });
  const rebased = plan.apply(
    raw.replace("9007199254740995", "9007199254740999"),
  );
  expect(rebased).toContain('"files":{"p":{"future":9007199254740999}}');
  expect(JSON.parse(rebased).elements[1]).toEqual(
    JSON.parse(output).elements[1],
  );
  expect(() => plan.apply(raw.replace('"width":80', '"width":90'))).toThrow(
    "dependencies changed",
  );
  expect(() =>
    plan.apply(
      raw.replace('"id":"node","type"', '"id":"node","isDeleted":true,"type"'),
    ),
  ).toThrow("dependencies changed");
  expect(() =>
    planLabel(
      raw,
      "label",
      {
        ...previous,
        text: "New",
        originalText: "New",
        fontSize: 30,
      },
      container,
    ),
  ).toThrow("Strict write supports existing labels on ordinary nodes.");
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
      const privatePath = await actualFetch(`${origin}/operator`);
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
              dataURL: `data:image/png;base64,${png}` as DataURL,
            },
          },
          appState: { viewBackgroundColor: "#1a2b3c" },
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
            { op: "text", id: "endLabel", text: "Beta", container: "end" },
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
      const { source, label, edge, end, endLabel } = draw.change.ids;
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
          write: true,
        }),
      });
      expect(grant.status).toBe(201);
      const { token: bearer } = await grant.json();
      const peerTarget = "frontend-peer";
      const peerEndpoint = `/agent/v1/rooms/${room}/browser/${peerTarget}`;
      const peerGrant = await actualFetch(origin + peerEndpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${operator}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          epoch,
          ttl_seconds: 60,
          read: true,
          write: true,
        }),
      });
      expect(peerGrant.status).toBe(201);
      const { token: peerBearer } = await peerGrant.json();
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
      let dropWriteReply = false;
      let blockHead = false;
      let failedHeads = 0;
      let blockRecovery = false;
      let mismatchEpoch = false;
      const recoveredRequests: string[] = [];
      let writeReplyGate: Promise<void> | undefined;
      let releaseWriteReply: () => void = () => {};
      let writeGate: Promise<void> | undefined;
      let ticketGate: Promise<void> | undefined;
      let releaseTicket: () => void = () => {};
      let releaseWrite: () => void = () => {};
      let writeRequest = "";
      let writeStatus: number | undefined;
      const writerStatuses: number[] = [];
      const writerPuts: Array<{
        base_revision: number;
        base_proposal: string;
        commit: {
          id: string;
          digest: string;
          revision: number;
          sealed: string;
          outcome: string;
        };
      }> = [];
      let releaseStaleProof: () => void = () => {};
      const staleProofGate = new Promise<void>((resolve) => {
        releaseStaleProof = resolve;
      });
      const staleProof = "PUT /applications/strict-fixture-superseded";
      let staleProofStatus: number | undefined;
      vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
        if (path.startsWith(`${peerEndpoint}/`)) {
          expect(new Headers(init.headers).get("Authorization")).toBe(
            `Bearer ${peerBearer}`,
          );
          return actualFetch(origin + path, init);
        }
        expect(path.startsWith(`${endpoint}/`)).toBe(true);
        expect(new Headers(init.headers).get("Authorization")).toBe(
          `Bearer ${bearer}`,
        );
        const request = `${init.method} ${path.slice(endpoint.length)}`;
        traffic.push(request);
        if (request === "GET /head" && blockHead) {
          failedHeads++;
          throw new TypeError(
            "Fixture temporarily disconnected the head read.",
          );
        }
        if (request.startsWith("GET /writes/requests/") && blockRecovery) {
          return new Response(null, { status: 503 });
        }
        if (request.startsWith("PUT /applications/")) {
          expect(window.h.state.viewBackgroundColor).toBe("#1a2b3c");
        }
        if (request === staleProof) {
          await staleProofGate;
        }
        if (request === "GET /writes/head") {
          await ticketGate;
        }
        if (request === "PUT /writes") {
          const candidate = JSON.parse(init.body as string);
          expect(readPendingLabel()).toBe(candidate.commit.id);
          writerPuts.push(candidate);
          writeRequest = candidate.commit.id;
          await writeGate;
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
        if (request === "GET /head" && mismatchEpoch) {
          const snapshot = await result.json();
          return new Response(
            JSON.stringify({
              ...snapshot,
              root: { ...snapshot.root, epoch: "wrong-epoch" },
            }),
            {
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        if (request === staleProof) {
          staleProofStatus = result.status;
        }
        if (request === "PUT /writes") {
          writeStatus = result.status;
          writerStatuses.push(result.status);
          await writeReplyGate;
          if (dropWriteReply && result.ok) {
            await result.body?.cancel();
            throw new Error("Fixture dropped the committed write reply.");
          }
        }
        if (request.startsWith("GET /writes/requests/") && result.ok) {
          recoveredRequests.push(request);
        }
        return result;
      });
      const mouse = new Pointer("mouse");
      const beginLabelEdit = (text: string, elementID = label) => {
        const textElement = window.h.elements.find(
          ({ id }) => id === elementID,
        )!;
        mouse.doubleClickAt(
          textElement.x + textElement.width / 2,
          textElement.y + textElement.height / 2,
        );
        const editor = document.querySelector<HTMLTextAreaElement>(
          ".excalidraw-textEditorContainer > textarea",
        );
        expect(editor).not.toBeNull();
        fireEvent.change(editor!, { target: { value: text } });
        return editor!;
      };
      const editLabel = (text: string, elementID = label) =>
        Keyboard.exitTextEditor(beginLabelEdit(text, elementID));
      window.history.replaceState({}, "", "/strict-room");
      const view = await render(
        <ExcalidrawApp
          strictLoopback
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
        expect(window.h.state.viewBackgroundColor).toBe("#1a2b3c");
        const beforeDisconnect = window.h.elements.map(({ id, version }) => ({
          id,
          version,
        }));
        const originalFiles = window.h.app.files;
        const proofCount = () =>
          traffic.filter((request) => request.startsWith("PUT /applications/"))
            .length;
        await waitFor(() =>
          expect(traffic).toContain("PUT /applications/strict-fixture-draw"),
        );
        const proofsBeforeDisconnect = proofCount();
        blockHead = true;
        await waitFor(() => expect(failedHeads).toBeGreaterThan(1), {
          timeout: 2000,
        });
        expect(
          window.h.elements.map(({ id, version }) => ({ id, version })),
        ).toEqual(beforeDisconnect);
        expect(window.h.app.files).toEqual(originalFiles);
        expect(window.h.state.viewBackgroundColor).toBe("#1a2b3c");
        expect(proofCount()).toBe(proofsBeforeDisconnect);

        await writeFile(
          input,
          JSON.stringify({
            protocol: 1,
            id: "strict-fixture-move",
            expect: before.tokens,
            ops: [{ op: "move", id: source, x: 90, y: 20 }],
          }),
        );
        blockHead = false;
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
        console.info(
          "Two head read failures retained verified canvas and PNG; the new head was attested after recovery with its background applied",
        );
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

        const beforeWrite = await command("scene", "list", ...auth);
        writeReplyGate = new Promise<void>((resolve) => {
          releaseWriteReply = resolve;
        });
        editLabel("Review");
        await waitFor(() => expect(writeStatus).toBe(201));
        const firstRequest = writeRequest;
        editLabel("Second", endLabel);
        await view.findByText(
          "This label was not saved because another label write is in progress.",
        );
        expect(
          window.h.elements.find(({ id }) => id === endLabel),
        ).toMatchObject({ text: "Beta" });
        expect(
          traffic.filter((request) => request === "PUT /writes"),
        ).toHaveLength(1);
        releaseWriteReply();
        writeReplyGate = undefined;
        act(() => window.collab.setErrorDialog(null));
        const firstReceipt = await actualFetch(
          `${origin}${endpoint}/writes/requests/${firstRequest}`,
          {
            headers: { Authorization: `Bearer ${bearer}` },
          },
        );
        expect(firstReceipt.status).toBe(200);
        expect((await firstReceipt.json()).receipt.id).toBe(firstRequest);
        console.info(
          "Overlapping label was explicitly declined; first writer receipt remained available",
        );
        const firstWrite = await command("scene", "list", ...auth);
        expect(firstWrite.revision).toBe(beforeWrite.revision + 1);
        const labelRecord = firstWrite.document.elements.find(
          ({ id }: { id: string }) => id === label,
        );
        expect(labelRecord).toMatchObject({
          text: "Review",
          originalText: "Review",
          containerId: source,
        });
        const unrelated = (result: typeof beforeWrite) =>
          result.document.elements.filter(
            ({ id }: { id: string }) => id !== label,
          );
        expect(unrelated(firstWrite)).toEqual(unrelated(beforeWrite));
        expect(firstWrite.document.files).toEqual(beforeWrite.document.files);
        console.info(
          `Browser label CAS HTTP 201; revision ${beforeWrite.revision} -> ${firstWrite.revision}; original records and files preserved`,
        );

        const waitForProjectedLabel = (record: { versionNonce: number }) =>
          waitFor(() =>
            expect(
              window.h.elements.find(({ id }) => id === label)?.versionNonce,
            ).toBe(record.versionNonce),
          );
        await waitForProjectedLabel(labelRecord);
        dropWriteReply = true;
        blockRecovery = true;
        writeStatus = undefined;
        editLabel("Verify");
        await waitFor(() => {
          expect(writeStatus).toBe(201);
          expect(traffic).toContain(`GET /writes/requests/${writeRequest}`);
        });
        const pendingRequest = writeRequest;
        const pendingNotice = `Strict label result is unconfirmed for request ${pendingRequest}.`;
        await view.findByText(pendingNotice);
        const failedBeforePending = failedHeads;
        blockHead = true;
        await waitFor(() =>
          expect(failedHeads).toBeGreaterThan(failedBeforePending),
        );
        expect(view.getByText(pendingNotice)).toBeTruthy();
        expect(window.h.elements.find(({ id }) => id === label)).toMatchObject({
          text: "Review",
        });
        expect(window.h.app.files).toEqual(originalFiles);
        expect(recoveredRequests).toHaveLength(0);
        blockRecovery = false;
        blockHead = false;
        await waitFor(() => {
          expect(recoveredRequests).toEqual([
            `GET /writes/requests/${pendingRequest}`,
          ]);
          expect(view.queryByText(pendingNotice)).toBeNull();
        });
        const recovered = await command("scene", "list", ...auth);
        expect(recovered.revision).toBe(firstWrite.revision + 1);
        const recoveredLabel = recovered.document.elements.find(
          ({ id }: { id: string }) => id === label,
        );
        expect(recoveredLabel.text).toBe("Verify");
        await waitForProjectedLabel(recoveredLabel);
        expect(traffic.filter((r) => r === "PUT /writes")).toHaveLength(2);
        expect(
          traffic.filter((r) => r === `GET /writes/requests/${pendingRequest}`)
            .length,
        ).toBeGreaterThanOrEqual(2);
        console.info(
          `Lost write reply recovered through the original request at revision ${recovered.revision}; no second PUT`,
        );

        // A second named writer independently reads and submits against the
        // same head while the mounted app's original PUT is held.
        const peer = new StrictProtocol(
          { room, epoch, key, bearer: peerBearer, target: peerTarget },
          () => true,
        );
        const peerSignal = transferableAbortController().signal;
        const peerHead = await peer.readWriteHead(peerSignal);
        const peerElements = JSON.parse(peerHead.raw).elements;
        const otherLabel = peerElements.find(
          ({ id }: { id: string }) => id === endLabel,
        );
        const otherNode = peerElements.find(
          ({ id }: { id: string }) => id === end,
        );
        const peerPlan = planLabel(
          peerHead.raw,
          endLabel,
          {
            ...otherLabel,
            text: "Peer",
            originalText: "Peer",
          },
          otherNode,
        )!;
        const peerIntent = await peer.createLabelIntent(peerPlan);
        const peerCandidate = await peer.prepareLabel(
          peerHead,
          peerIntent,
          peerPlan.apply(),
        );

        writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        writeStatus = undefined;
        editLabel("Joint");
        await waitFor(() => expect(writerPuts).toHaveLength(3));
        const initialAttempt = writerPuts[2];
        expect(initialAttempt.base_revision).toBe(peerCandidate.base_revision);
        expect(initialAttempt.base_proposal).toBe(peerCandidate.base_proposal);
        expect(await peer.submitLabel(peerCandidate, peerSignal)).toBe(
          "committed",
        );
        releaseWrite();
        await waitFor(() => {
          expect(writerPuts).toHaveLength(4);
          expect(recoveredRequests).toContain(
            `GET /writes/requests/${initialAttempt.commit.id}`,
          );
          expect(readPendingLabel()).toBeNull();
        });
        expect(writerStatuses.slice(-2)).toEqual([409, 201]);
        const retry = writerPuts[3];
        expect(retry.base_revision).toBe(initialAttempt.base_revision + 1);
        expect(retry.commit).toMatchObject({
          id: initialAttempt.commit.id,
          digest: initialAttempt.commit.digest,
        });
        expect(retry.commit.sealed).not.toBe(initialAttempt.commit.sealed);
        expect(retry.commit.outcome).not.toBe(initialAttempt.commit.outcome);
        const disjoint = await command("scene", "list", ...auth);
        expect(disjoint.revision).toBe(recovered.revision + 2);
        const ownJoint = disjoint.document.elements.find(
          ({ id }: { id: string }) => id === label,
        );
        expect(ownJoint.text).toBe("Joint");
        expect(
          disjoint.document.elements.find(
            ({ id }: { id: string }) => id === endLabel,
          ).text,
        ).toBe("Peer");
        const unedited = (result: typeof disjoint) =>
          result.document.elements.filter(
            ({ id }: { id: string }) => id !== label && id !== endLabel,
          );
        expect(unedited(disjoint)).toEqual(unedited(recovered));
        expect(disjoint.document.files).toEqual(recovered.document.files);
        await waitForProjectedLabel(ownJoint);
        console.info(
          `Two named writers committed distinct labels at revisions ${
            disjoint.revision - 1
          } and ${
            disjoint.revision
          }; original ID and digest recovered after dropping the rebased reply`,
        );

        dropWriteReply = false;
        writeStatus = undefined;
        writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        editLabel("Stale");
        await waitFor(() =>
          expect(traffic.filter((r) => r === "PUT /writes")).toHaveLength(5),
        );
        await writeFile(
          input,
          JSON.stringify({
            protocol: 1,
            id: "strict-fixture-writer-race",
            expect: disjoint.tokens,
            ops: [
              { op: "set-text", id: label, text: "Later" },
              {
                op: "rectangle",
                id: "extra",
                x: 240,
                y: 300,
                width: 30,
                height: 30,
              },
            ],
          }),
        );
        const advanced = await command(
          "scene",
          "apply",
          ...auth,
          "--input",
          input,
          "--confirm",
          "room",
        );
        releaseWrite();
        await view.findByText(
          "The strict label dependencies changed. Check the current scene.",
        );
        expect(writeStatus).toBe(409);
        const final = await command("scene", "list", ...auth);
        expect(final.revision).toBe(disjoint.revision + 1);
        expect(writerPuts).toHaveLength(5);
        expect(
          final.document.elements.find(({ id }: { id: string }) => id === label)
            .text,
        ).toBe("Later");
        expect(
          final.document.elements.some(
            ({ id }: { id: string }) => id === advanced.change.ids.extra,
          ),
        ).toBe(true);
        expect(final.document.files).toEqual(beforeWrite.document.files);
        const inspected = await command("scene", "get", ...auth, "--id", label);
        expect(inspected.match.element).toMatchObject({
          text: "Later",
          containerId: source,
        });
        const output = join(dir, "original.png");
        const original = await command(
          "asset",
          "get",
          ...auth,
          "--id",
          "original-png",
          "--output",
          output,
        );
        const recoveredPng = await readFile(output);
        expect(recoveredPng).toEqual(Buffer.from(png, "base64"));
        expect(original.revision).toBe(final.revision);
        console.info(
          `Stale label PUT HTTP 409; Go CLI read label at revision ${
            final.revision
          } and original PNG ${createHash("sha256")
            .update(recoveredPng)
            .digest("hex")}`,
        );

        await waitFor(() =>
          expect(
            window.h.elements.some(
              ({ id }) => id === advanced.change.ids.extra,
            ),
          ).toBe(true),
        );
        act(() => window.collab.setErrorDialog(null));
        writeStatus = undefined;
        writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        editLabel("Leave");
        await waitFor(() =>
          expect(traffic.filter((r) => r === "PUT /writes")).toHaveLength(6),
        );
        const shareOpener = view.getByTitle("Live collaboration...");
        shareOpener.focus();
        fireEvent.click(shareOpener);
        const status = await view.findByText("Strict room active");
        const strictShare = status.closest<HTMLElement>(".ShareDialog")!;
        const panel = within(strictShare);
        expect(panel.getByRole("status")).toHaveTextContent(
          "Strict room active",
        );
        expect(
          panel.getByText("Stopping the session leaves this strict room."),
        ).toBeVisible();
        expect(
          panel.queryByRole("button", { name: "Start session" }),
        ).toBeNull();
        expect(
          panel.queryByRole("button", { name: "Export to Link" }),
        ).toBeNull();
        expect(panel.queryByRole("button", { name: "Copy link" })).toBeNull();
        expect
          .soft(strictShare.closest('[role="dialog"]'))
          .toHaveAccessibleName("Live collaboration");
        const stop = panel.getByRole("button", { name: "Stop session" });
        stop.focus();
        fireEvent.click(stop, { detail: 0 });
        await waitFor(() => expect(strictShare).not.toBeInTheDocument());
        expect.soft(shareOpener).toHaveFocus();
        releaseWrite();
        await view.findByText(
          `Strict label result is unconfirmed for request ${writeRequest}.`,
        );
        await waitFor(() => expect(window.h.elements).toHaveLength(0));
        expect(window.h.app.files).toEqual({});
        const count = traffic.length;
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(traffic).toHaveLength(count);
        expect(writeStatus).toBeUndefined();
        const left = await command("scene", "list", ...auth);
        expect(left.revision).toBe(final.revision);
        expect(left.document).toEqual(final.document);
        expect(readPendingLabel()).toBe(writeRequest);
        act(() => window.collab.setErrorDialog(null));
        await openShare(view);
        const closeEnded = await getInactiveShare(
          view,
          "Strict room session ended",
          "To rejoin, use the trusted local entry for fresh admission.",
        );
        await waitFor(() => expect(closeEnded).toHaveFocus());
        fireEvent.click(closeEnded);
        expect(view.queryByText("Strict room session ended")).toBeNull();
        expect(readPendingLabel()).toBe(writeRequest);
        expect(traffic).toHaveLength(count);
        expect(window.location.pathname).toBe("/strict-room");
        // The fixture proved this gated write never reached the coordinator.
        clearPendingLabel(writeRequest);
        console.info(
          "Share Stop preserved the pending request ID and cancelled the gated write; reopened Share showed the ended state without a room request",
        );
        expect(
          traffic.filter((r) => r === "PUT /applications/strict-fixture-move"),
        ).toHaveLength(1);
      } finally {
        releaseStaleProof();
        releaseWrite();
        releaseWriteReply();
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
      const integrity = await render(
        <ExcalidrawApp
          takeStrictAdmission={() => ({ room, epoch, bearer, target, key })}
        />,
      );
      try {
        await waitFor(() =>
          expect(window.h.elements.some(({ id }) => id === label)).toBe(true),
        );
        mismatchEpoch = true;
        await integrity.findByText(
          "Strict room epoch or revision does not match.",
        );
        expect(window.h.elements).toHaveLength(0);
        expect(window.h.app.files).toEqual({});
        const stoppedAt = traffic.length;
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(traffic).toHaveLength(stoppedAt);
        expect(traffic.at(-1)).toBe("GET /head");
        console.info(
          "A mismatched epoch closed the mounted session without another proof or retry",
        );
      } finally {
        integrity.unmount();
      }
      mismatchEpoch = false;
      writeGate = undefined;
      const mountWriter = (strictLoopback = false) =>
        render(
          <ExcalidrawApp
            strictLoopback={strictLoopback}
            takeStrictAdmission={() => ({ room, epoch, bearer, target, key })}
          />,
        );
      const otherRoom = "/#room=other-synthetic-room,abcdefghijklmnopqrstuv";
      const switching = await mountWriter();
      const beforeSwitch = await command("scene", "list", ...auth);
      try {
        await waitFor(() =>
          expect(window.h.elements.some(({ id }) => id === label)).toBe(true),
        );
        const editor = beginLabelEdit("Wrong");
        const writesBeforeSwitch = traffic.filter(
          (request) => request === "PUT /writes",
        ).length;
        // pushState deliberately changes the address without firing hashchange.
        // The synchronous submit guard must stop the write itself.
        window.history.pushState({}, "", otherRoom);
        Keyboard.exitTextEditor(editor);
        await switching.findByText(
          "The strict room was closed after the page address changed.",
        );
        expect(window.h.elements).toHaveLength(0);
        expect(window.h.app.files).toEqual({});
        expect(window.h.app.imageCache.size).toBe(0);
        expect(
          traffic.filter((request) => request === "PUT /writes"),
        ).toHaveLength(writesBeforeSwitch);
        const switched = await command("scene", "list", ...auth);
        expect(switched.revision).toBe(beforeSwitch.revision);
        expect(switched.document).toEqual(beforeSwitch.document);
        expect(readPendingLabel()).toBeNull();
        console.info(
          "Same-task hash change stopped the strict room before another PUT; CLI head and PNG preserved",
        );
      } finally {
        switching.unmount();
        window.history.replaceState({}, "", "/");
      }

      const hashEvent = await mountWriter();
      try {
        await waitFor(() =>
          expect(window.h.elements.some(({ id }) => id === label)).toBe(true),
        );
        act(() => {
          window.location.hash = otherRoom.slice(1);
        });
        await hashEvent.findByText(
          "The strict room was closed after the page address changed.",
        );
        expect(window.h.elements).toHaveLength(0);
        expect(window.h.app.files).toEqual({});
        expect(window.h.app.imageCache.size).toBe(0);
      } finally {
        hashEvent.unmount();
        window.history.replaceState({}, "", "/");
      }

      const fromReloadMount = traffic.length;
      const reloading = await mountWriter();
      let interruptedRequest = "";
      const putsBeforeReload = traffic.filter(
        (request) => request === "PUT /writes",
      ).length;
      const storageBeforeReload = Object.entries(window.sessionStorage);
      try {
        await waitFor(() =>
          expect(window.h.elements.some(({ id }) => id === label)).toBe(true),
        );
        writeStatus = undefined;
        writeReplyGate = new Promise<void>((resolve) => {
          releaseWriteReply = resolve;
        });
        await waitFor(() =>
          expect(traffic.slice(fromReloadMount)).toContain(
            "PUT /applications/strict-fixture-writer-race",
          ),
        );
        editLabel("Fresh");
        await waitFor(() => expect(writeStatus).toBe(201));
        interruptedRequest = writeRequest;
        expect(readPendingLabel()).toBe(interruptedRequest);
        expect(
          Object.entries(window.sessionStorage).filter(
            ([key]) =>
              !storageBeforeReload.some(([existing]) => key === existing),
          ),
        ).toEqual([["excalidraw.strict.pending-label", interruptedRequest]]);
        const committed = await command("scene", "get", ...auth, "--id", label);
        expect(committed.revision).toBe(beforeSwitch.revision + 1);
        expect(committed.match.element.text).toBe("Fresh");
        act(() => window.dispatchEvent(new Event("pagehide")));
        expect(window.h.elements).toHaveLength(0);
        expect(window.h.app.files).toEqual({});
        expect(window.h.app.imageCache.size).toBe(0);
        expect(readPendingLabel()).toBe(interruptedRequest);
      } finally {
        reloading.unmount();
        releaseWriteReply();
        writeReplyGate = undefined;
      }
      const afterPageHide = traffic.length;
      window.history.replaceState({}, "", otherRoom);
      const withoutGrant = await render(<ExcalidrawApp />);
      try {
        await withoutGrant.findByText(pendingLabelNotice(interruptedRequest));
        expect(window.h.elements).toHaveLength(0);
        expect(window.h.app.files).toEqual({});
        expect(traffic).toHaveLength(afterPageHide);
      } finally {
        withoutGrant.unmount();
        window.history.replaceState({}, "", "/");
      }
      const worker = Object.assign(new EventTarget(), {
        controller: null as object | null,
      });
      const previousWorker = Object.getOwnPropertyDescriptor(
        navigator,
        "serviceWorker",
      );
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: worker,
      });
      window.history.replaceState({}, "", "/strict-room");
      const readmitted = await mountWriter(true);
      try {
        await waitFor(() => {
          expect(readPendingLabel()).toBeNull();
          expect(recoveredRequests).toContain(
            `GET /writes/requests/${interruptedRequest}`,
          );
          expect(
            window.h.elements.find(({ id }) => id === label),
          ).toMatchObject({ text: "Fresh" });
        });
        expect(
          traffic.filter((request) => request === "PUT /writes"),
        ).toHaveLength(putsBeforeReload + 1);
        console.info(
          "Reload remount reported only the pending ID; fresh admission authenticated the original receipt using GET and cleared that ID",
        );

        const advanceUnrelated = async (id: string, x: number) => {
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
                  y: 360,
                  width: 20,
                  height: 20,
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

        const writesAtReadmission = writerPuts.length;
        const trafficAtReadmission = traffic.length;
        const beforePreflight = await command("scene", "list", ...auth);
        ticketGate = new Promise<void>((resolve) => {
          releaseTicket = resolve;
        });
        editLabel("Early");
        await waitFor(() =>
          expect(traffic.slice(trafficAtReadmission)).toContain(
            "GET /writes/head",
          ),
        );
        await advanceUnrelated("strict-preflight-advance", 140);
        releaseTicket();
        ticketGate = undefined;
        await waitFor(() => {
          expect(writerPuts).toHaveLength(writesAtReadmission + 1);
          expect(readPendingLabel()).toBeNull();
          expect(
            window.h.elements.find(({ id }) => id === label),
          ).toMatchObject({ text: "Early" });
        });
        expect(writerPuts[writesAtReadmission].base_revision).toBe(
          beforePreflight.revision + 1,
        );
        const afterPreflight = await command("scene", "list", ...auth);
        expect(afterPreflight.revision).toBe(beforePreflight.revision + 2);
        console.info(
          "An advance before the first PUT used the new head and sent exactly one PUT",
        );

        const authoritative = afterPreflight.document.elements.find(
          ({ id }: { id: string }) => id === label,
        );
        await waitFor(() =>
          expect(
            window.h.elements.find(({ id }) => id === label)?.versionNonce,
          ).toBe(authoritative.versionNonce),
        );
        const writesAtLimit = writerPuts.length;
        writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        editLabel("Limit");
        await waitFor(() => expect(writerPuts).toHaveLength(writesAtLimit + 1));
        await advanceUnrelated("strict-limit-first", 180);
        const releaseFirst = releaseWrite;
        writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        releaseFirst();
        await waitFor(() => expect(writerPuts).toHaveLength(writesAtLimit + 2));
        await advanceUnrelated("strict-limit-second", 220);
        releaseWrite();
        await readmitted.findByText(
          "The strict room declined the label edit. Check the current scene.",
        );
        expect(writerPuts).toHaveLength(writesAtLimit + 2);
        expect(writerStatuses.slice(-2)).toEqual([409, 409]);
        expect(readPendingLabel()).toBeNull();
        const limited = await command("scene", "get", ...auth, "--id", label);
        expect(limited.revision).toBe(afterPreflight.revision + 2);
        expect(limited.match.element.text).toBe("Early");
        console.info("A second HEAD_MOVED stopped the write with no third PUT");

        const putsBeforeWorker = writerPuts.length;
        writeGate = new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
        await waitFor(() =>
          expect(
            window.h.elements.find(({ id }) => id === label),
          ).toMatchObject({
            versionNonce: limited.match.element.versionNonce,
          }),
        );
        expect(Object.keys(window.h.app.files)).toContain("original-png");
        editLabel("Worker");
        await waitFor(() =>
          expect(writerPuts).toHaveLength(putsBeforeWorker + 1),
        );
        const workerRequest = writeRequest;
        const draft = beginLabelEdit("Unsaved worker draft");
        const focusDraft = vi.spyOn(draft, "focus");
        const trafficBeforeWorker = traffic.length;
        act(() => {
          worker.controller = {};
          worker.dispatchEvent(new Event("controllerchange"));
        });
        releaseWrite();
        await readmitted.findByText(
          `${strictWorkerNotice} ${pendingLabelNotice(workerRequest)}`,
        );
        expect(window.h.elements).toHaveLength(0);
        expect(window.h.app.files).toEqual({});
        expect(readPendingLabel()).toBe(workerRequest);
        expect.soft(draft).not.toBeInTheDocument();
        draft.dispatchEvent(new Event("blur"));
        expect.soft(focusDraft).not.toHaveBeenCalled();
        act(() => {
          window.collab.setErrorDialog(null);
          worker.dispatchEvent(new Event("controllerchange"));
        });
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(window.collab.state.errorMessage).toBeNull();
        expect(traffic).toHaveLength(trafficBeforeWorker);
        expect(
          (await command("scene", "get", ...auth, "--id", label)).revision,
        ).toBe(limited.revision);
        console.info(
          "Worker control closed the mounted session, cleared the canvas and PNG cache, and preserved the pending request with no follow-up",
        );
      } finally {
        releaseTicket();
        releaseWrite();
        readmitted.unmount();
        if (previousWorker) {
          Object.defineProperty(navigator, "serviceWorker", previousWorker);
        } else {
          Reflect.deleteProperty(navigator, "serviceWorker");
        }
      }
    } finally {
      server.kill();
      await rm(dir, { recursive: true, force: true });
    }
  },
  20_000,
);
