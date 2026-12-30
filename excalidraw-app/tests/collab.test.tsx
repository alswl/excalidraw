import { vi } from "vitest";
import {
  act,
  GlobalTestState,
  render,
  waitFor,
} from "@excalidraw/excalidraw/tests/test-utils";
import {
  actionClearCanvas,
  actionLoadScene,
} from "@excalidraw/excalidraw/actions";
import { createPasteEvent } from "@excalidraw/excalidraw/clipboard";
import { Pointer } from "@excalidraw/excalidraw/tests/helpers/ui";
import { ShapeCache } from "@excalidraw/excalidraw/scene/ShapeCache";
import * as filesystem from "@excalidraw/excalidraw/data/filesystem";
import * as blob from "@excalidraw/excalidraw/data/blob";
import type { FileId } from "@excalidraw/excalidraw/element/types";
import { resolvablePromise } from "@excalidraw/excalidraw/utils";
import ExcalidrawApp from "../App";
import { API } from "@excalidraw/excalidraw/tests/helpers/api";
import { syncInvalidIndices } from "@excalidraw/excalidraw/fractionalIndex";
import {
  createRedoAction,
  createUndoAction,
} from "@excalidraw/excalidraw/actions/actionHistory";
import { CaptureUpdateAction, newElementWith } from "@excalidraw/excalidraw";

const { h } = window;

Object.defineProperty(window, "crypto", {
  value: {
    getRandomValues: (arr: number[]) =>
      arr.forEach((v, i) => (arr[i] = Math.floor(Math.random() * 256))),
    subtle: {
      generateKey: () => {},
      exportKey: () => ({ k: "sTdLvMC_M3V8_vGa3UVRDg" }),
    },
  },
});

vi.mock("../../excalidraw-app/data/firebase.ts", () => {
  const loadFromFirebase = async () => null;
  const saveToFirebase = () => {};
  const isSavedToFirebase = () => true;
  const saveSceneToFirebaseForMigration = () => {};
  const loadFilesFromFirebase = async () => ({
    loadedFiles: [],
    erroredFiles: [],
  });
  const saveFilesToFirebase = async () => ({
    savedFiles: new Map(),
    erroredFiles: new Map(),
  });

  return {
    loadFromFirebase,
    saveToFirebase,
    isSavedToFirebase,
    loadFilesFromFirebase,
    saveFilesToFirebase,
    saveSceneToFirebaseForMigration,
  };
});

vi.mock("socket.io-client", () => {
  return {
    default: () => {
      return {
        close: () => {},
        on: () => {},
        once: () => {},
        off: () => {},
        emit: () => {},
      };
    },
  };
});

/**
 * These test would deserve to be extended by testing collab with (at least) two clients simultanouesly,
 * while having access to both scenes, appstates stores, histories and etc.
 * i.e. multiplayer history tests could be a good first candidate, as we could test both history stacks simultaneously.
 */
describe("collaboration", () => {
  it("should allow to undo / redo even on force-deleted elements", async () => {
    await render(<ExcalidrawApp />);
    const rect1Props = {
      type: "rectangle",
      id: "A",
      height: 200,
      width: 100,
    } as const;

    const rect2Props = {
      type: "rectangle",
      id: "B",
      width: 100,
      height: 200,
    } as const;

    const rect1 = API.createElement({ ...rect1Props });
    const rect2 = API.createElement({ ...rect2Props });

    API.updateScene({
      elements: syncInvalidIndices([rect1, rect2]),
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });

    API.updateScene({
      elements: syncInvalidIndices([
        rect1,
        newElementWith(h.elements[1], { isDeleted: true }),
      ]),
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });

    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(2);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
      expect(h.elements).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
    });

    // one form of force deletion happens when starting the collab, not to sync potentially sensitive data into the server
    window.collab.startCollaboration(null);

    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(2);
      // we never delete from the local snapshot as it is used for correct diff calculation
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
      expect(h.elements).toEqual([expect.objectContaining(rect1Props)]);
    });

    const undoAction = createUndoAction(h.history, h.store);
    act(() => h.app.actionManager.executeAction(undoAction));

    // with explicit undo (as addition) we expect our item to be restored from the snapshot!
    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(1);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: false }),
      ]);
      expect(h.elements).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: false }),
      ]);
    });

    // simulate force deleting the element remotely
    API.updateScene({
      elements: syncInvalidIndices([rect1]),
      captureUpdate: CaptureUpdateAction.NEVER,
    });

    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(1);
      expect(API.getRedoStack().length).toBe(1);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
      expect(h.elements).toEqual([expect.objectContaining(rect1Props)]);
    });

    const redoAction = createRedoAction(h.history, h.store);
    act(() => h.app.actionManager.executeAction(redoAction));

    // with explicit redo (as removal) we again restore the element from the snapshot!
    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(2);
      expect(API.getRedoStack().length).toBe(0);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
      expect(h.elements).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true }),
      ]);
    });

    act(() => h.app.actionManager.executeAction(undoAction));

    // simulate local update
    API.updateScene({
      elements: syncInvalidIndices([
        h.elements[0],
        newElementWith(h.elements[1], { x: 100 }),
      ]),
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });

    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(2);
      expect(API.getRedoStack().length).toBe(0);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: false, x: 100 }),
      ]);
      expect(h.elements).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: false, x: 100 }),
      ]);
    });

    act(() => h.app.actionManager.executeAction(undoAction));

    // we expect to iterate the stack to the first visible change
    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(1);
      expect(API.getRedoStack().length).toBe(1);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: false, x: 0 }),
      ]);
      expect(h.elements).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: false, x: 0 }),
      ]);
    });

    // simulate force deleting the element remotely
    API.updateScene({
      elements: syncInvalidIndices([rect1]),
      captureUpdate: CaptureUpdateAction.NEVER,
    });

    // snapshot was correctly updated and marked the element as deleted
    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(1);
      expect(API.getRedoStack().length).toBe(1);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining(rect1Props),
        expect.objectContaining({ ...rect2Props, isDeleted: true, x: 0 }),
      ]);
      expect(h.elements).toEqual([expect.objectContaining(rect1Props)]);
    });

    act(() => h.app.actionManager.executeAction(redoAction));

    // with explicit redo (as update) we again restored the element from the snapshot!
    await waitFor(() => {
      expect(API.getUndoStack().length).toBe(2);
      expect(API.getRedoStack().length).toBe(0);
      expect(API.getSnapshot()).toEqual([
        expect.objectContaining({ id: "A", isDeleted: false }),
        expect.objectContaining({ id: "B", isDeleted: true, x: 100 }),
      ]);
      expect(h.history.isRedoStackEmpty).toBeTruthy();
      expect(h.elements).toEqual([
        expect.objectContaining({ id: "A", isDeleted: false }),
        expect.objectContaining({ id: "B", isDeleted: true, x: 100 }),
      ]);
    });
  });
});

describe("image insertion during collaboration", () => {
  const fileId = "fixture-image" as FileId;
  const elementFromPoint = Object.getOwnPropertyDescriptor(
    document,
    "elementFromPoint",
  );

  const decodedImage = () => {
    const image = document.createElement("img");
    Object.defineProperties(image, {
      naturalWidth: { value: 12 },
      naturalHeight: { value: 8 },
    });
    return image;
  };

  const startPaste = async (cache = true) => {
    await render(<ExcalidrawApp />, { localStorageData: { elements: [] } });
    act(() => {
      void window.collab.startCollaboration(null);
    });
    await waitFor(() => expect(window.collab.getActiveRoomLink()).toBeTruthy());

    Object.assign(document, { elementFromPoint: () => GlobalTestState.canvas });
    vi.spyOn(blob, "resizeImageFile").mockImplementation(async (file) => file);
    if (cache) {
      h.app.imageCache.set(fileId, {
        image: decodedImage(),
        mimeType: "image/png",
      });
    }
    const id = resolvablePromise<FileId>();
    const generateId = vi
      .spyOn(blob, "generateIdFromFile")
      .mockReturnValueOnce(id);
    const insert = vi.spyOn(h.app, "insertImageElement");
    const png = await API.loadFile("./fixtures/smiley_embedded_v2.png");

    act(() => {
      document.dispatchEvent(createPasteEvent({ files: [png] }));
    });
    await waitFor(() => expect(generateId).toHaveBeenCalled());
    const [original] = insert.mock.calls[0];
    const finish = async () => {
      await act(async () => {
        id.resolve(fileId);
        await insert.mock.results[0].value;
      });
    };
    return { original, finish, releaseID: () => id.resolve(fileId) };
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (elementFromPoint) {
      Object.defineProperty(document, "elementFromPoint", elementFromPoint);
    } else {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
    window.history.replaceState({}, "", "/");
  });

  it("completes the current image after a room snapshot replaces its object", async () => {
    const { original, finish } = await startPaste();
    const current = newElementWith(original, {
      x: 137,
      width: 170,
      opacity: 42,
    });
    API.updateScene({
      elements: [current],
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    expect(h.app.scene.getElement(original.id)).toBe(current);
    expect(current.fileId).toBeNull();

    const onChange = vi.fn();
    const unsubscribe = h.app.onChangeEmitter.on(onChange);
    await finish();
    unsubscribe();

    expect(onChange).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: original.id, fileId }),
      ]),
      expect.anything(),
      expect.objectContaining({ [fileId]: expect.anything() }),
    );
    expect(h.app.scene.getElement(original.id)).toMatchObject({
      fileId,
      x: 137,
      width: 170,
      opacity: 42,
    });
    expect(h.app.files[fileId].dataURL).toMatch(/^data:image\/png;base64,/);
    expect(original.fileId).toBeNull();
  });

  it.each([
    "deleted",
    "rebound",
    "replaced scene",
    "loading scene",
    "left room",
  ] as const)(
    "does not publish a pending paste after the image is %s",
    async (change) => {
      const { original, finish } = await startPaste();
      if (change === "deleted") {
        API.updateScene({
          elements: [newElementWith(original, { isDeleted: true })],
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      } else if (change === "rebound") {
        API.updateScene({
          elements: [
            newElementWith(original, { fileId: "other-file" as FileId }),
          ],
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      } else if (change === "replaced scene") {
        act(() => h.app.scene.replaceAllElements([]));
        // A new document can restore the same ID. It is not the old paste.
        API.updateScene({
          elements: [{ ...original }],
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      } else if (change === "loading scene") {
        API.updateScene({
          appState: { isLoading: true },
          elements: [{ ...original }],
        });
      } else {
        act(() => window.collab.stopCollaboration(false));
        expect(window.collab.isCollaborating()).toBe(false);
      }
      const before = { ...h.app.scene.getElement(original.id) };

      await finish();

      expect(h.app.scene.getElement(original.id)).toEqual(before);
      expect(h.app.files[fileId]).toBeUndefined();
      expect(original.fileId).toBeNull();
    },
  );

  it("leaves the last room geometry alone when decoding finishes after Stop", async () => {
    const { original, finish, releaseID } = await startPaste();
    const cached = h.app.imageCache.get(fileId)!;
    const decoded = resolvablePromise<HTMLImageElement>();
    h.app.imageCache.set(fileId, { ...cached, image: decoded });

    await act(async () => {
      releaseID();
    });
    await waitFor(() =>
      expect(h.app.scene.getElement(original.id)).toMatchObject({ fileId }),
    );
    act(() => window.collab.stopCollaboration(false));
    const before = { ...h.app.scene.getElement(original.id) };

    decoded.resolve(await cached.image);
    await finish();

    expect(h.app.scene.getElement(original.id)).toEqual(before);
  });

  it("redraws the current image when an uncached decode finishes after replacement", async () => {
    const image = decodedImage();
    vi.stubGlobal(
      "Image",
      class {
        constructor() {
          return image;
        }
      },
    );
    const { original, finish, releaseID } = await startPaste(false);
    await act(async () => {
      releaseID();
    });
    await waitFor(() =>
      expect(h.app.imageCache.get(fileId)?.image).toBeInstanceOf(Promise),
    );
    const current = newElementWith(original, { width: 173 });
    API.updateScene({
      elements: [current],
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    const invalidate = vi.spyOn(ShapeCache, "delete");
    const redraw = vi.spyOn(h.app.scene, "triggerUpdate");

    await act(async () => {
      image.dispatchEvent(new Event("load"));
      await finish();
    });

    expect(h.app.scene.getElement(original.id)).toBe(current);
    expect(current.width).toBe(173);
    expect(invalidate).toHaveBeenCalledWith(current);
    expect(redraw).toHaveBeenCalled();
  });

  it.each(["click", "drag", "move after click"] as const)(
    "finishes the image tool's %s placement when decode is delayed",
    async (placement) => {
      await render(<ExcalidrawApp />, { localStorageData: { elements: [] } });
      API.setAppState({ height: 600 });
      const png = await API.loadFile("./fixtures/smiley_embedded_v2.png");
      vi.spyOn(filesystem, "fileOpen").mockResolvedValue(png);
      vi.spyOn(blob, "generateIdFromFile").mockResolvedValue(fileId);
      vi.spyOn(blob, "resizeImageFile").mockImplementation(
        async (file) => file,
      );
      const decoded = resolvablePromise<HTMLImageElement>();
      h.app.imageCache.set(fileId, { image: decoded, mimeType: "image/png" });
      const insert = vi.spyOn(h.app, "insertImageElement");
      act(() => h.app.setActiveTool({ type: "image" }));
      await waitFor(() =>
        expect(h.app.scene.getNonDeletedElements()[0]).toMatchObject({
          fileId,
        }),
      );
      const pointer = new Pointer("mouse");
      pointer.downAt(170, 180);
      if (placement === "drag") {
        pointer.moveTo(330, 290);
      }
      pointer.upAt();
      const original = h.app.scene.getNonDeletedElements()[0];
      if (placement === "move after click") {
        API.updateScene({ elements: [newElementWith(original, { x: 337 })] });
      }
      const { x, y, width, height } = h.app.scene.getElement(original.id)!;

      await act(async () => {
        const image = decodedImage();
        h.app.imageCache.set(fileId, { image, mimeType: "image/png" });
        decoded.resolve(image);
        await insert.mock.results[0].value;
      });

      const live = h.app.scene.getElement(original.id)!;
      if (placement === "click") {
        expect(live.width / live.height).toBeCloseTo(12 / 8);
        expect(live.x + live.width / 2).toBeCloseTo(x + width / 2);
        expect(live.y + live.height / 2).toBeCloseTo(y + height / 2);
      } else {
        expect(live).toMatchObject({ x, y, width, height });
      }
    },
  );

  it.each([false, true])(
    "stacks two HTML images after replacement (concurrent move: %s)",
    async (moved) => {
      await render(<ExcalidrawApp />, { localStorageData: { elements: [] } });
      Object.assign(document, {
        elementFromPoint: () => GlobalTestState.canvas,
      });
      API.setAppState({ height: 600 });
      const png = await API.loadFile("./fixtures/smiley_embedded_v2.png");
      vi.spyOn(blob, "ImageURLToFile").mockResolvedValue(png);
      vi.spyOn(blob, "resizeImageFile").mockImplementation(
        async (file) => file,
      );
      const id = resolvablePromise<FileId>();
      const generateId = vi
        .spyOn(blob, "generateIdFromFile")
        .mockReturnValueOnce(id)
        .mockResolvedValue(fileId);
      h.app.imageCache.set(fileId, {
        image: decodedImage(),
        mimeType: "image/png",
      });
      const pointer = new Pointer("mouse");
      pointer.moveTo(170, 180);
      const insert = vi.spyOn(h.app, "insertImageElement");
      h.app.pasteFromClipboard(
        createPasteEvent({
          types: {
            "text/html":
              '<img src="https://example.invalid/one.png"><img src="https://example.invalid/two.png">',
          },
        }),
      );
      await waitFor(() => expect(generateId).toHaveBeenCalledTimes(1));
      const original = h.app.scene.getNonDeletedElements()[0];
      const current = newElementWith(
        original,
        moved ? { x: 300, y: 400, width: 120, height: 80 } : {},
        true,
      );
      API.updateScene({
        elements: [current],
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      await act(async () => {
        id.resolve(fileId);
      });
      await waitFor(() => expect(insert).toHaveBeenCalledTimes(2));
      await act(async () => {
        await insert.mock.results[1].value;
      });

      const [first, second] = h.app.scene.getNonDeletedElements();
      expect(first).toMatchObject({ fileId });
      expect(second).toMatchObject({ fileId });
      if (moved) {
        expect(first).toMatchObject({ x: 300, y: 400, width: 120, height: 80 });
      }
      expect(second.y).toBe(first.y + first.height + 25);
    },
  );

  it.each([
    { name: "100-unit grid", gridModeEnabled: true, decodeFails: false },
    {
      name: "uncached decode failure",
      gridModeEnabled: false,
      decodeFails: true,
    },
  ])(
    "keeps the next HTML image below the first with $name",
    async ({ gridModeEnabled, decodeFails }) => {
      await render(<ExcalidrawApp />, { localStorageData: { elements: [] } });
      Object.assign(document, {
        elementFromPoint: () => GlobalTestState.canvas,
      });
      API.setAppState({ height: 600, gridModeEnabled, gridSize: 100 });

      const png = await API.loadFile("./fixtures/smiley_embedded_v2.png");
      vi.spyOn(blob, "ImageURLToFile").mockResolvedValue(png);
      vi.spyOn(blob, "resizeImageFile").mockImplementation(
        async (file) => file,
      );
      const secondID = "second-fixture-image" as FileId;
      vi.spyOn(blob, "generateIdFromFile")
        .mockResolvedValueOnce(fileId)
        .mockResolvedValueOnce(secondID);
      h.app.imageCache.set(fileId, {
        image: decodedImage(),
        mimeType: "image/png",
      });
      const secondImage = decodedImage();
      if (decodeFails) {
        vi.stubGlobal(
          "Image",
          class {
            constructor() {
              return secondImage;
            }
          },
        );
      } else {
        h.app.imageCache.set(secondID, {
          image: secondImage,
          mimeType: "image/png",
        });
      }

      const pointer = new Pointer("mouse");
      pointer.moveTo(170, 180);
      const insert = vi.spyOn(h.app, "insertImageElement");
      h.app.pasteFromClipboard(
        createPasteEvent({
          types: {
            "text/html":
              '<img src="https://example.invalid/one.png"><img src="https://example.invalid/two.png">',
          },
        }),
      );
      await waitFor(() => expect(insert).toHaveBeenCalledTimes(2));
      if (decodeFails) {
        await waitFor(() =>
          expect(h.app.imageCache.get(secondID)?.image).toBeInstanceOf(Promise),
        );
      }
      await act(async () => {
        if (decodeFails) {
          secondImage.dispatchEvent(new Event("error"));
        }
        await insert.mock.results[1].value;
      });

      const [first, second] = h.app.scene.getNonDeletedElements();
      expect(first).toMatchObject({
        fileId,
        height: 8,
        y: gridModeEnabled ? 196 : 176,
      });
      expect(second).toMatchObject({
        fileId: secondID,
        height: decodeFails ? 100 : 8,
      });
      if (decodeFails) {
        expect(second).toMatchObject({ status: "error" });
      }
      expect(second.y).toBe(first.y + first.height + 25);
    },
  );

  it.each([
    "scene reset",
    "empty room exit",
    "file open",
    "clear canvas",
  ] as const)(
    "drops the remaining HTML images after %s during the first insertion",
    async (change) => {
      await render(<ExcalidrawApp />, { localStorageData: { elements: [] } });
      act(() => {
        void window.collab.startCollaboration(null);
      });
      await waitFor(() =>
        expect(window.collab.getActiveRoomLink()).toBeTruthy(),
      );
      Object.assign(document, {
        elementFromPoint: () => GlobalTestState.canvas,
      });
      const png = await API.loadFile("./fixtures/smiley_embedded_v2.png");
      vi.spyOn(blob, "ImageURLToFile").mockResolvedValue(png);
      vi.spyOn(blob, "resizeImageFile").mockImplementation(
        async (file) => file,
      );
      const first = resolvablePromise<FileId>();
      const generateId = vi
        .spyOn(blob, "generateIdFromFile")
        .mockReturnValueOnce(first)
        .mockResolvedValue(fileId);
      h.app.imageCache.set(fileId, {
        image: decodedImage(),
        mimeType: "image/png",
      });
      const insert = vi.spyOn(h.app, "insertImageElement");
      h.app.pasteFromClipboard(
        createPasteEvent({
          types: {
            "text/html":
              '<img src="https://example.invalid/one.png"><img src="https://example.invalid/two.png">',
          },
        }),
      );
      await waitFor(() => expect(generateId).toHaveBeenCalledTimes(1));
      const expected: string[] = [];
      if (change === "scene reset") {
        // eslint-disable-next-line dot-notation
        act(() => h.app["resetScene"]({ resetLoadingState: true }));
      } else if (change === "empty room exit") {
        API.updateScene({ elements: [] });
        act(() => window.collab.stopCollaboration(false));
      } else if (change === "file open") {
        const replacement = API.createElement({
          type: "rectangle",
          id: "replacement",
          width: 50,
          height: 50,
        });
        const file = new File(
          [
            JSON.stringify({
              type: "excalidraw",
              elements: [replacement],
              files: {},
            }),
          ],
          "replacement.excalidraw",
          { type: "application/vnd.excalidraw+json" },
        );
        vi.spyOn(filesystem, "fileOpen").mockResolvedValue(file);
        act(() => h.app.actionManager.executeAction(actionLoadScene, "ui"));
        expected.push(replacement.id);
        await waitFor(() =>
          expect(
            h.app.scene.getNonDeletedElements().map(({ id }) => id),
          ).toEqual(expected),
        );
      } else {
        act(() => h.app.actionManager.executeAction(actionClearCanvas, "ui"));
        expect(h.app.scene.getNonDeletedElements()).toHaveLength(0);
      }
      await act(async () => {
        first.resolve(fileId);
        await insert.mock.results[0].value;
      });
      expect(insert).toHaveBeenCalledTimes(1);
      expect(h.app.scene.getNonDeletedElements().map(({ id }) => id)).toEqual(
        expected,
      );
      expect(h.app.files[fileId]).toBeUndefined();
    },
  );
});
