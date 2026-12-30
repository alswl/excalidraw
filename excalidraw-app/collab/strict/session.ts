import { CaptureUpdateAction, restoreElements } from "@excalidraw/excalidraw";
import { getDefaultAppState } from "@excalidraw/excalidraw/appState";
import type { ImportedDataState } from "@excalidraw/excalidraw/data/types";
import { syncInvalidIndices } from "@excalidraw/excalidraw/fractionalIndex";
import type {
  ExcalidrawElement,
  ExcalidrawTextElement,
} from "@excalidraw/excalidraw/element/types";
import type {
  BinaryFileData,
  ExcalidrawImperativeAPI,
  TextEditEvent,
} from "@excalidraw/excalidraw/types";
import type { StrictProtocol } from "./protocol";
import { decodeBase64, StrictError, StrictTransportError } from "./protocol";
import { planLabel } from "./label";
import {
  clearPendingLabel,
  pendingLabelNotice,
  readPendingLabel,
  reservePendingLabel,
} from "./pendingLabel";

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
  const background =
    isRecord(doc.appState) && Object.hasOwn(doc.appState, "viewBackgroundColor")
      ? doc.appState.viewBackgroundColor
      : getDefaultAppState().viewBackgroundColor;
  if (
    typeof background !== "string" ||
    /^(?:currentcolor|inherit|initial|unset|revert(?:-layer)?)$|\bvar\(/i.test(
      background.trim(),
    )
  ) {
    throw new StrictError("The strict room canvas background is unsupported.");
  }
  const color = new Option().style;
  color.color = background;
  if (!color.color) {
    throw new StrictError("The strict room canvas background is unsupported.");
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
  return { elements, files, background };
};

export class StrictSession {
  private controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  #head?: ProtocolHead;
  #projection?: Awaited<ReturnType<typeof project>>;
  private needsFreshHead = false;
  private reportedRevision?: number;
  #draft?: { id: string; base?: ProtocolHead };
  #pending?: Awaited<ReturnType<StrictProtocol["prepareLabel"]>>;
  #restoredRequest = readPendingLabel();
  private writing = false;
  private reproject = false;

  constructor(
    private protocol: StrictProtocol,
    private editor: ExcalidrawImperativeAPI,
    private onError: (message: string) => void,
    private onWriteError: (message: string) => void,
    private onWriteRecovered: (request: string) => void,
    private guardAddress: () => boolean,
    private onReady: () => void,
  ) {}

  start() {
    if (this.#restoredRequest) {
      this.onWriteError(pendingLabelNotice(this.#restoredRequest));
    }
    void this.refresh();
  }

  stop() {
    const request = this.#pending?.commit.id ?? this.#restoredRequest;
    this.controller.abort();
    clearTimeout(this.timer);
    this.#head = undefined;
    this.#projection = undefined;
    this.#draft = undefined;
    this.#pending = undefined;
    this.#restoredRequest = null;
    return request;
  }

  onTextEdit(event: TextEditEvent) {
    if (this.controller.signal.aborted) {
      return;
    }
    if (event.phase === "start") {
      this.#draft = { id: event.id, base: this.#head };
      return;
    }
    const draft = this.#draft;
    this.#draft = undefined;
    if (!this.protocol.canWrite) {
      this.restoreVerifiedProjection();
      this.onWriteError("The strict room grant is read-only.");
      return;
    }
    if (this.writing) {
      this.restoreVerifiedProjection();
      this.onWriteError(
        "This label was not saved because another label write is in progress.",
      );
      return;
    }
    const pending = this.#pending?.commit.id ?? this.#restoredRequest;
    if (pending) {
      this.restoreVerifiedProjection();
      this.onWriteError(pendingLabelNotice(pending));
      return;
    }
    if (this.needsFreshHead) {
      this.restoreVerifiedProjection();
      this.onWriteError(
        "This label was not saved while the strict room reconnects.",
      );
      return;
    }
    if (draft?.id !== event.element.id || !draft.base) {
      this.restoreVerifiedProjection();
      this.onWriteError("The label has no verified write base.");
      return;
    }
    void this.saveLabel(draft.base, event.element);
  }

  private restoreVerifiedProjection() {
    this.reproject = true;
    if (this.#projection) {
      this.applyProjection(this.#projection);
    }
  }

  private applyProjection(projection: Awaited<ReturnType<typeof project>>) {
    this.editor.updateScene({
      elements: structuredClone(projection.elements),
      appState: { viewBackgroundColor: projection.background },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  }

  private async bounded<T>(work: (signal: AbortSignal) => Promise<T>) {
    const deadline = new AbortController();
    const abort = () => deadline.abort();
    const timeout = setTimeout(abort, 5000);
    this.controller.signal.addEventListener("abort", abort, { once: true });
    try {
      this.controller.signal.throwIfAborted();
      return await work(deadline.signal);
    } finally {
      clearTimeout(timeout);
      this.controller.signal.removeEventListener("abort", abort);
    }
  }

  private async saveLabel(base: ProtocolHead, label: ExcalidrawTextElement) {
    this.writing = true;
    let reserved: string | undefined;
    let unconfirmed = false;
    try {
      const container = this.editor
        .getSceneElementsIncludingDeleted()
        .find(({ id }) => id === label.containerId);
      const plan = planLabel(base.raw, label.id, label, container);
      if (!plan) {
        return;
      }
      const intent = await this.protocol.createLabelIntent(plan);
      for (let attempt = 0; attempt < 2; attempt++) {
        const head = await this.bounded(async (signal) => {
          const fresh = await this.protocol.readWriteHead(signal);
          if (fresh.revision > base.revision) {
            await project(fresh.raw, signal);
          }
          return fresh;
        });
        const advanced = head.revision > base.revision;
        if (
          !advanced &&
          (attempt !== 0 ||
            head.revision !== base.revision ||
            head.proposal !== base.proposal)
        ) {
          throw new StrictError(
            "The strict room write head changed inconsistently.",
          );
        }
        const raw = plan.apply(advanced ? head.raw : undefined);
        const candidate = await this.protocol.prepareLabel(head, intent, raw);
        this.controller.signal.throwIfAborted();
        if (!this.guardAddress()) {
          return;
        }
        if (head.expiresAt <= Date.now()) {
          throw new StrictError("The strict room write ticket expired.");
        }
        if (!reserved) {
          if (!reservePendingLabel(intent.id)) {
            throw new StrictError(
              "This label was not saved because the tab could not reserve its recovery ID.",
            );
          }
          reserved = intent.id;
        }
        this.#pending = candidate;
        unconfirmed = true;
        const result = await this.bounded((signal) =>
          this.protocol.submitLabel(candidate, signal),
        ).catch(() => "unknown");
        if (this.controller.signal.aborted) {
          return;
        }
        unconfirmed = result === "unknown";
        // An already-advanced preflight spends the same retry allowance.
        if (
          result === "head_moved" &&
          attempt === 0 &&
          !advanced &&
          head.expiresAt > Date.now()
        ) {
          continue;
        }
        if (result === "rejected" || result === "head_moved") {
          throw new StrictError(
            "The strict room declined the label edit. Check the current scene.",
          );
        }
        if (result === "unknown") {
          unconfirmed = !(await this.bounded((signal) =>
            this.protocol.recoverLabel(candidate, signal),
          ).catch(() => false));
          if (unconfirmed) {
            throw new StrictError(pendingLabelNotice(intent.id));
          }
        }
        return;
      }
    } catch (error) {
      if (!this.controller.signal.aborted) {
        this.onWriteError(
          error instanceof StrictError
            ? error.message
            : "Strict label write could not be verified.",
        );
      }
    } finally {
      if (reserved && !unconfirmed && !this.controller.signal.aborted) {
        this.#pending = undefined;
        clearPendingLabel(reserved);
      }
      this.writing = false;
      this.reproject = true;
    }
  }

  private async refresh() {
    const deadline = new AbortController();
    const abort = () => deadline.abort();
    const timeout = setTimeout(abort, 5000);
    this.controller.signal.addEventListener("abort", abort, { once: true });
    try {
      const signal = deadline.signal;
      if (this.#draft || this.writing) {
        return;
      }
      const head = await this.protocol.readHead(signal);
      if (this.#draft || this.writing) {
        return;
      }
      if (
        this.#head &&
        (head.revision < this.#head.revision ||
          (head.revision === this.#head.revision &&
            head.proposal !== this.#head.proposal))
      ) {
        throw new StrictError("The strict room head changed inconsistently.");
      }

      if (
        this.reproject ||
        head.revision !== this.#head?.revision ||
        (this.reportedRevision !== head.revision && head.provenance)
      ) {
        const projection = await project(head.raw, signal);
        const { elements, files, background } = projection;
        while (this.editor.getAppState().isLoading) {
          signal.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        signal.throwIfAborted();
        if (!this.guardAddress() || this.#draft || this.writing) {
          return;
        }
        this.editor.addFiles(Array.from(files.values(), ({ file }) => file));
        this.applyProjection(projection);
        // updateScene updates React app state asynchronously. Prove the
        // background after the state commit, along with elements and files.
        while (this.editor.getAppState().viewBackgroundColor !== background) {
          if (signal.aborted) {
            throw new StrictError(
              "The editor did not apply the strict canvas background.",
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        signal.throwIfAborted();
        if (!this.guardAddress() || this.#draft || this.writing) {
          this.reproject = true;
          return;
        }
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
        const firstVerifiedHead = !this.#head;
        this.#head = head;
        this.#projection = projection;
        if (firstVerifiedHead) {
          this.onReady();
        }
        this.reproject = false;
        if (head.provenance && this.reportedRevision !== head.revision) {
          this.reportedRevision = head.revision;
          await this.protocol.attest(
            head.provenance,
            files.size ? "ready" : "none",
            signal,
          );
        }
      }
      this.needsFreshHead = false;
      const pending = this.#pending;
      const restored = this.#restoredRequest;
      const request = pending?.commit.id ?? restored;
      if (request && this.protocol.canWrite) {
        const recovered = await (pending
          ? this.protocol.recoverLabel(pending, signal)
          : this.protocol.recoverStoredLabel(request, signal)
        ).catch(() => false);
        if (recovered && !this.controller.signal.aborted) {
          this.#pending = undefined;
          this.#restoredRequest = null;
          clearPendingLabel(request);
          this.onWriteRecovered(request);
        }
      }
    } catch (error) {
      if (!this.controller.signal.aborted) {
        if (error instanceof StrictTransportError && this.#head) {
          this.needsFreshHead = true;
          if (!this.#draft && !this.writing) {
            this.restoreVerifiedProjection();
          }
          return;
        }
        const request = this.stop();
        const message =
          error instanceof StrictError || error instanceof StrictTransportError
            ? error.message
            : "Strict room verification failed.";
        this.onError(
          request ? `${message} ${pendingLabelNotice(request)}` : message,
        );
      }
    } finally {
      clearTimeout(timeout);
      this.controller.signal.removeEventListener("abort", abort);
      if (!this.controller.signal.aborted) {
        this.timer = setTimeout(() => void this.refresh(), 500);
      }
    }
  }
}
