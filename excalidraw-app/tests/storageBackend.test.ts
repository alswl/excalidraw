import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";

import type Portal from "../collab/Portal";
import type { AppState } from "@excalidraw/excalidraw/types";
import type { FileId } from "@excalidraw/excalidraw/element/types";
import type { SyncableExcalidrawElement } from "../data";

import { saveToFirebase, saveFilesToFirebase } from "../data/firebase";

import { getStorageBackend } from "../data/config";
import { saveFilesToHttpStorage } from "../data/httpStorage";

vi.mock("../data/firebase", () => ({
  isSavedToFirebase: vi.fn(),
  saveToFirebase: vi.fn(),
  loadFromFirebase: vi.fn(),
  saveFilesToFirebase: vi.fn(),
  loadFilesFromFirebase: vi.fn(),
  saveSceneToFirebaseForMigration: vi.fn(),
}));

describe("Firebase storage backend contract", () => {
  const portal = {} as Portal;
  const appState = {} as AppState;

  beforeEach(() => {
    vi.stubEnv("VITE_APP_STORAGE_BACKEND", "firebase");
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns stored elements as an array", async () => {
    const elements = [{ id: "element-1" } as SyncableExcalidrawElement];

    vi.mocked(saveToFirebase).mockResolvedValue(elements);

    const backend = await getStorageBackend();

    const result = await backend.saveToStorageBackend(
      portal,
      elements,
      appState,
    );

    expect(Array.isArray(result)).toBe(true);
    expect(result).toEqual(elements);
  });

  it("returns false when no scene is saved", async () => {
    vi.mocked(saveToFirebase).mockResolvedValue(null);

    const backend = await getStorageBackend();

    const result = await backend.saveToStorageBackend(portal, [], appState);

    expect(result).toBe(false);
  });

  it("returns file IDs as arrays instead of Maps", async () => {
    const savedFiles = ["saved-file" as FileId];
    const erroredFiles = ["failed-file" as FileId];

    vi.mocked(saveFilesToFirebase).mockResolvedValue({
      savedFiles,
      erroredFiles,
    });

    const backend = await getStorageBackend();

    const result = await backend.saveFilesToStorageBackend({
      prefix: "test",
      files: [],
    });

    expect(Array.isArray(result.savedFiles)).toBe(true);
    expect(Array.isArray(result.erroredFiles)).toBe(true);
    expect(result).toEqual({ savedFiles, erroredFiles });
  });
});

describe("HTTP storage file upload", () => {
  const id = "test-file" as FileId;

  const files = [
    {
      id,
      buffer: new Uint8Array([1, 2, 3]),
    },
  ];

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("marks successful uploads as saved", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 200 })),
    );

    const result = await saveFilesToHttpStorage({
      prefix: "test",
      files,
    });

    expect(result.savedFiles).toEqual([id]);
    expect(result.erroredFiles).toEqual([]);
  });

  it("marks HTTP errors as failed uploads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(null, { status: 500 })),
    );

    const result = await saveFilesToHttpStorage({
      prefix: "test",
      files,
    });

    expect(result.savedFiles).toEqual([]);
    expect(result.erroredFiles).toEqual([id]);
  });

  it("marks network errors as failed uploads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("Network error")),
    );

    const result = await saveFilesToHttpStorage({
      prefix: "test",
      files,
    });

    expect(result.savedFiles).toEqual([]);
    expect(result.erroredFiles).toEqual([id]);
  });
});
