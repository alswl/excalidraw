import type {
  ExcalidrawElement,
  ExcalidrawTextElement,
} from "@excalidraw/excalidraw/element/types";
import { StrictError } from "./protocol";

type Span = { start: number; end: number };

// Locate value spans in an already authenticated JSON document. Replacing only
// known value spans preserves even unknown numbers outside JS's safe range.
const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"]+/gy;
const spaces = /\s*/y;
const spans = (raw: string, start: number, object: boolean) => {
  const result = new Map<string, Span>();
  const token = (at: number) => {
    spaces.lastIndex = at;
    spaces.exec(raw);
    tokens.lastIndex = spaces.lastIndex;
    const value = tokens.exec(raw);
    if (!value) {
      throw new StrictError("Invalid strict document structure.");
    }
    return { value: value[0], start: value.index, end: tokens.lastIndex };
  };
  const first = token(start);
  const stop = object ? "}" : "]";
  if (first.value !== (object ? "{" : "[")) {
    throw new StrictError("Invalid strict document structure.");
  }
  let next = token(first.end);
  while (next.value !== stop) {
    const key = object
      ? (JSON.parse(next.value) as string)
      : String(result.size);
    if (object) {
      next = token(token(next.end).end);
    }
    const valueStart = next.start;
    if (next.value === "{" || next.value === "[") {
      let depth = 1;
      do {
        next = token(next.end);
        if (next.value === "{" || next.value === "[") {
          depth++;
        } else if (next.value === "}" || next.value === "]") {
          depth--;
        }
      } while (depth);
    }
    if (result.has(key)) {
      throw new StrictError("Duplicate strict document field.");
    }
    result.set(key, { start: valueStart, end: next.end });
    next = token(next.end);
    if (next.value === ",") {
      next = token(next.end);
    }
  }
  return { values: result, close: next.start };
};

const allowedNodes = new Set(["rectangle", "ellipse", "diamond"]);
const labelLayout = [
  "angle",
  "fontFamily",
  "fontSize",
  "lineHeight",
  "autoResize",
  "textAlign",
  "verticalAlign",
] as const;

export const planLabel = (
  raw: string,
  id: string,
  edit: ExcalidrawTextElement,
  visibleContainer?: ExcalidrawElement,
) => {
  const doc = JSON.parse(raw);
  const index = doc.elements.findIndex(
    (element: { id: string }) => element.id === id,
  );
  const source = doc.elements[index];
  const container = doc.elements.find(
    (element: { id: string }) => element.id === source?.containerId,
  );
  if (
    source?.type !== "text" ||
    source.isDeleted ||
    source.locked ||
    !container ||
    container.isDeleted ||
    container.locked ||
    !allowedNodes.has(container.type) ||
    !visibleContainer ||
    visibleContainer.id !== container.id ||
    (["type", "x", "y", "width", "height", "angle"] as const).some(
      (field) => (visibleContainer[field] ?? 0) !== (container[field] ?? 0),
    ) ||
    source.frameId ||
    container.frameId ||
    source.groupIds?.length ||
    container.groupIds?.length ||
    container.angle ||
    source.angle ||
    !Array.isArray(container.boundElements) ||
    container.boundElements.filter(
      (ref: { id: string; type: string }) =>
        ref.type === "text" && ref.id === id,
    ).length !== 1 ||
    edit.id !== id ||
    edit.containerId !== source.containerId ||
    edit.isDeleted ||
    labelLayout.some(
      (field) => Object.hasOwn(source, field) && source[field] !== edit[field],
    ) ||
    !edit.originalText.trim() ||
    !edit.text.trim() ||
    !Number.isSafeInteger(source.version) ||
    source.version < 1 ||
    source.version >= 0x7fffffff
  ) {
    throw new StrictError(
      "Strict write supports existing labels on ordinary nodes.",
    );
  }
  if (source.originalText === edit.originalText) {
    return null;
  }
  if (
    new TextEncoder().encode(edit.originalText).byteLength > 4096 ||
    [edit.originalText, edit.text].some((text) =>
      /[\uD800-\uDFFF]/u.test(text),
    ) ||
    ![
      edit.x,
      edit.y,
      edit.width,
      edit.height,
      container.x,
      container.y,
      container.width,
      container.height,
    ].every(
      (value) =>
        typeof value === "number" &&
        Number.isFinite(value) &&
        Math.abs(value) <= 1e6,
    ) ||
    edit.width <= 0 ||
    edit.height <= 0 ||
    edit.x < container.x ||
    edit.y < container.y ||
    edit.x + edit.width > container.x + container.width ||
    edit.y + edit.height > container.y + container.height
  ) {
    throw new StrictError("The edited label must fit the existing node.");
  }
  const changes = {
    text: edit.text,
    originalText: edit.originalText,
    x: edit.x,
    y: edit.y,
    width: edit.width,
    height: edit.height,
    version: source.version + 1,
    versionNonce: crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff,
    updated: Date.now(),
  };
  return {
    id,
    originalText: edit.originalText,
    apply: (latest?: string) => {
      const next = latest ?? raw;
      if (latest !== undefined) {
        requireUnchangedDependencies(raw, latest, id, container.id);
      }
      const labelIndex =
        latest === undefined ? index : findLabelIndex(latest, id);
      return replaceLabelFields(next, labelIndex, changes);
    },
  };
};

type LabelFields = Record<string, string | number>;

const findLabelIndex = (raw: string, id: string) =>
  JSON.parse(raw).elements.findIndex(
    (element: { id: string }) => element.id === id,
  );

const elementSpans = (raw: string) => {
  const root = spans(raw, 0, true);
  return spans(raw, root.values.get("elements")!.start, false).values;
};

type DependencyElement = {
  id: string;
  type: string;
  version: number;
  versionNonce: number;
  isDeleted?: boolean;
  containerId?: string;
  boundElements?: { id: string; type: string }[];
  startBinding?: { elementId: string };
  endBinding?: { elementId: string };
};

const dependencyRecords = (raw: string, labelID: string, nodeID: string) => {
  const all = new Map<string, { raw: string; element: DependencyElement }>();
  for (const { start, end } of elementSpans(raw).values()) {
    const record = raw.slice(start, end);
    const element = JSON.parse(record) as DependencyElement;
    if (typeof element?.id !== "string" || all.has(element.id)) {
      throw new StrictError(
        "The strict label dependencies could not be verified.",
      );
    }
    all.set(element.id, { raw: record, element });
  }

  const records = new Map<string, string>();
  const requireLive = (id: string) => {
    const record = all.get(id);
    if (
      !record ||
      record.element.isDeleted ||
      !Number.isSafeInteger(record.element.version) ||
      !Number.isSafeInteger(record.element.versionNonce)
    ) {
      throw new StrictError("The strict label dependencies changed.");
    }
    records.set(id, record.raw);
    return record.element;
  };
  const label = requireLive(labelID);
  const node = requireLive(nodeID);
  if (label.containerId !== nodeID || !Array.isArray(node.boundElements)) {
    throw new StrictError("The strict label dependencies changed.");
  }

  // A node label's layout uses its container, not an opposite endpoint
  // or another node's label. Preserve and check incident arrows as records.
  const known = new Map([[labelID, "text"]]);
  for (const ref of node.boundElements) {
    if (ref.id === labelID && ref.type === "text") {
      continue;
    }
    if (ref.type !== "arrow" || known.has(ref.id)) {
      throw new StrictError(
        "The strict label dependencies could not be verified.",
      );
    }
    const arrow = requireLive(ref.id);
    if (
      arrow.type !== "arrow" ||
      (arrow.startBinding?.elementId !== nodeID &&
        arrow.endBinding?.elementId !== nodeID)
    ) {
      throw new StrictError("The strict label dependencies changed.");
    }
    known.set(ref.id, "arrow");
  }
  for (const { element } of all.values()) {
    if (
      !element.isDeleted &&
      (element.containerId === nodeID ||
        element.startBinding?.elementId === nodeID ||
        element.endBinding?.elementId === nodeID) &&
      known.get(element.id) !== element.type
    ) {
      throw new StrictError("The strict label dependencies changed.");
    }
  }
  return records;
};

const requireUnchangedDependencies = (
  base: string,
  latest: string,
  labelID: string,
  nodeID: string,
) => {
  const original = dependencyRecords(base, labelID, nodeID);
  const current = dependencyRecords(latest, labelID, nodeID);
  if (
    original.size !== current.size ||
    Array.from(original).some(([id, record]) => current.get(id) !== record)
  ) {
    throw new StrictError(
      "The strict label dependencies changed. Check the current scene.",
    );
  }
};

const replaceLabelFields = (
  raw: string,
  labelIndex: number,
  changes: LabelFields,
) => {
  const label = spans(
    raw,
    elementSpans(raw).get(String(labelIndex))!.start,
    true,
  );
  const missing: string[] = [];
  const replacements = [];
  for (const [field, value] of Object.entries(changes)) {
    const slot = label.values.get(field);
    const json = JSON.stringify(value);
    if (slot) {
      replacements.push({ ...slot, json });
    } else {
      missing.push(`${JSON.stringify(field)}:${json}`);
    }
  }
  if (missing.length) {
    replacements.push({
      start: label.close,
      end: label.close,
      json: `,${missing.join(",")}`,
    });
  }
  let candidate = raw;
  for (const { start, end, json } of replacements.sort(
    (a, b) => b.start - a.start,
  )) {
    candidate = candidate.slice(0, start) + json + candidate.slice(end);
  }
  return candidate;
};
