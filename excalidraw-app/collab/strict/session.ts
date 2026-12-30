import { CaptureUpdateAction, restoreElements } from "@excalidraw/excalidraw";
import type { ImportedDataState } from "@excalidraw/excalidraw/data/types";
import { syncInvalidIndices } from "@excalidraw/excalidraw/fractionalIndex";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type {
  BinaryFileData,
  ExcalidrawImperativeAPI,
} from "@excalidraw/excalidraw/types";
import type { StrictProtocol } from "./protocol";
import { decodeBase64, StrictError } from "./protocol";

type ProtocolHead = Awaited<ReturnType<StrictProtocol["readHead"]>>;
type RecordValue = Record<string, unknown>;
const isRecord = (input: unknown): input is RecordValue =>
  !!input && typeof input === "object" && !Array.isArray(input);

const rasterError = () =>
  new StrictError("A strict room PNG is unavailable or invalid.");
const pngBytes = (file: Pick<BinaryFileData, "mimeType" | "dataURL">) => {
  if (
    file.mimeType !== "image/png" ||
    !file.dataURL.startsWith("data:image/png;base64,") ||
    file.dataURL.length > 4 * 1024 * 1024
  ) {
    throw rasterError();
  }
  const bytes = decodeBase64(
    file.dataURL.slice("data:image/png;base64,".length),
  );
  const header = new DataView(bytes.buffer);
  if (
    bytes.length < 24 ||
    header.getUint32(0) !== 0x89504e47 ||
    header.getUint32(4) !== 0x0d0a1a0a ||
    header.getUint32(12) !== 0x49484452
  ) {
    throw rasterError();
  }
  const w = header.getUint32(16);
  const h = header.getUint32(20);
  if (!w || !h || w > 4096 || h > 4096 || w * h > 8_000_000) {
    throw rasterError();
  }
  return bytes;
};

const supported = new Set([
  "rectangle",
  "ellipse",
  "diamond",
  "arrow",
  "text",
  "image",
]);
const meaningfulFields = [
  "type",
  "x",
  "y",
  "width",
  "height",
  "angle",
  "version",
  "versionNonce",
  "isDeleted",
  "fileId",
  "status",
  "scale",
  "crop",
  "points",
  "startBinding",
  "endBinding",
  "containerId",
  "boundElements",
  "text",
  "originalText",
] as const;

const canonicalValue = (input: unknown): unknown => {
  if (Array.isArray(input)) {
    return input.map(canonicalValue);
  }
  if (isRecord(input)) {
    return Object.fromEntries(
      Object.keys(input)
        .sort()
        .map((key) => [key, canonicalValue(input[key])]),
    );
  }
  return input;
};
const same = (a: unknown, b: unknown) =>
  JSON.stringify(canonicalValue(a)) === JSON.stringify(canonicalValue(b));

const comparableField = (key: string, value: unknown) => {
  if (key === "boundElements") {
    return value ?? [];
  }
  if ((key === "startBinding" || key === "endBinding") && isRecord(value)) {
    return {
      elementId: value.elementId,
      focus: value.focus ?? 0,
      gap: value.gap ?? 0,
      fixedPoint: value.fixedPoint ?? null,
    };
  }
  return value;
};

const project = async (raw: string, signal: AbortSignal) => {
  // The authenticated source stays as text. Restoring the editor projection
  // must never normalize fields or round numbers in the source document.
  const doc: unknown = JSON.parse(raw);
  if (
    !isRecord(doc) ||
    doc.type !== "excalidraw" ||
    !Array.isArray(doc.elements) ||
    doc.elements.length > 1000 ||
    !isRecord(doc.files)
  ) {
    throw new StrictError("Invalid strict room document.");
  }
  const sourceElements = doc.elements;
  const ids = new Set<string>();
  const files = new Map<string, { file: BinaryFileData; bytes: Uint8Array }>();
  for (const element of doc.elements) {
    if (
      !isRecord(element) ||
      typeof element.id !== "string" ||
      !element.id ||
      ids.has(element.id) ||
      typeof element.type !== "string" ||
      !supported.has(element.type)
    ) {
      throw new StrictError("The strict room contains an unsupported element.");
    }
    ids.add(element.id);
    if (element.type !== "image" || element.isDeleted) {
      continue;
    }
    const id = element.fileId;
    if (typeof id !== "string" || !Object.hasOwn(doc.files, id)) {
      throw rasterError();
    }
    if (files.has(id)) {
      continue;
    }
    const record = doc.files[id];
    if (
      !isRecord(record) ||
      record.id !== id ||
      record.mimeType !== "image/png" ||
      typeof record.dataURL !== "string"
    ) {
      throw rasterError();
    }
    const file = {
      id,
      mimeType: record.mimeType,
      dataURL: record.dataURL,
      created: typeof record.created === "number" ? record.created : 0,
    } as BinaryFileData;
    const bytes = pngBytes(file);
    signal.throwIfAborted();
    const bitmap = await createImageBitmap(
      new Blob([bytes], { type: "image/png" }),
    );
    bitmap.close();
    files.set(id, { file, bytes });
  }
  // Strict scene order is the array order. Reuse the editor's fractional
  // index repair on a scratch copy and carry just the derived indices over.
  // The repair normally bumps editor versions, which are canonical here.
  const ordered = syncInvalidIndices(
    structuredClone(sourceElements) as ExcalidrawElement[],
  );
  const elements = restoreElements(
    sourceElements.map((element, i) => ({
      ...element,
      index: ordered[i].index,
    })) as ImportedDataState["elements"],
    null,
  );
  if (elements.length !== sourceElements.length) {
    throw new StrictError(
      "The editor projection changed the strict element count.",
    );
  }
  for (const [i, element] of elements.entries()) {
    const source = sourceElements[i] as RecordValue;
    if (element.id !== source.id) {
      throw new StrictError(
        "The editor projection changed strict element identity or order.",
      );
    }
    const changedField = meaningfulFields.find(
      (key) =>
        Object.hasOwn(source, key) &&
        !same(
          comparableField(key, source[key]),
          comparableField(key, Reflect.get(element, key)),
        ),
    );
    if (changedField) {
      throw new StrictError(
        `The editor projection changed the strict ${changedField} field.`,
      );
    }
  }
  return { elements, files };
};

export class StrictSession {
  private controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  #head?: ProtocolHead;
  private reportedRevision?: number;

  constructor(
    private protocol: StrictProtocol,
    private editor: ExcalidrawImperativeAPI,
    private onError: (message: string) => void,
  ) {}

  start() {
    void this.refresh();
  }

  stop() {
    this.controller.abort();
    clearTimeout(this.timer);
    this.#head = undefined;
  }

  private async refresh() {
    const deadline = new AbortController();
    const abort = () => deadline.abort();
    const timeout = setTimeout(abort, 5000);
    this.controller.signal.addEventListener("abort", abort, { once: true });
    try {
      const signal = deadline.signal;
      const head = await this.protocol.readHead(signal);
      if (
        this.#head &&
        (head.revision < this.#head.revision ||
          (head.revision === this.#head.revision &&
            head.proposal !== this.#head.proposal))
      ) {
        throw new StrictError("The strict room head changed inconsistently.");
      }

      if (
        head.revision !== this.#head?.revision ||
        (this.reportedRevision !== head.revision && head.provenance)
      ) {
        const { elements, files } = await project(head.raw, signal);
        while (this.editor.getAppState().isLoading) {
          signal.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        signal.throwIfAborted();
        this.editor.addFiles(Array.from(files.values(), ({ file }) => file));
        this.editor.updateScene({
          elements: structuredClone(elements),
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        const visible = this.editor.getSceneElementsIncludingDeleted();
        if (!same(visible, elements)) {
          throw new StrictError(
            "The editor did not apply the expected strict scene.",
          );
        }
        const actualFiles = this.editor.getFiles();
        for (const [id, { bytes }] of files) {
          const actual = Object.hasOwn(actualFiles, id) && actualFiles[id];
          if (!actual || actual.id !== id) {
            throw rasterError();
          }
          const readback = pngBytes(actual);
          if (
            readback.length !== bytes.length ||
            !readback.every((value, i) => value === bytes[i])
          ) {
            throw rasterError();
          }
        }
        this.#head = head;
        if (head.provenance) {
          this.reportedRevision = head.revision;
          await this.protocol.attest(
            head.provenance,
            files.size ? "ready" : "none",
            signal,
          );
        }
      }
      this.controller.signal.throwIfAborted();
      this.timer = setTimeout(() => void this.refresh(), 500);
    } catch (error) {
      if (!this.controller.signal.aborted) {
        this.stop();
        this.onError(
          error instanceof StrictError
            ? error.message
            : "Strict room verification failed.",
        );
      }
    } finally {
      clearTimeout(timeout);
      this.controller.signal.removeEventListener("abort", abort);
    }
  }
}
