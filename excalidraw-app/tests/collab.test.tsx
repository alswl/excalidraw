import { vi } from "vitest";
import {
  act,
  GlobalTestState,
  render,
  waitFor,
} from "@excalidraw/excalidraw/tests/test-utils";
import { createPasteEvent } from "@excalidraw/excalidraw/clipboard";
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

  const startPaste = async () => {
    await render(<ExcalidrawApp />);
    act(() => {
      void window.collab.startCollaboration(null);
    });
    await waitFor(() => expect(window.collab.getActiveRoomLink()).toBeTruthy());

    Object.assign(document, { elementFromPoint: () => GlobalTestState.canvas });
    vi.spyOn(blob, "resizeImageFile").mockImplementation(async (file) => file);
    const image = document.createElement("img");
    Object.defineProperties(image, {
      naturalWidth: { value: 12 },
      naturalHeight: { value: 8 },
    });
    h.app.imageCache.set(fileId, { image, mimeType: "image/png" });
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
});
