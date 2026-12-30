import { isStrictAdmission, readStrictJSON, StrictError } from "./protocol";
import type { StrictAdmission } from "./protocol";

const strictPath = "/strict-room";
const endpoint = "/strict-room/admission";
const admissionFields = [
  "version",
  "room",
  "epoch",
  "target",
  "bearer",
  "key",
  "read",
  "attest",
  "write",
];

export const isLoopback = (hostname: string) =>
  ["127.0.0.1", "localhost", "[::1]"].includes(hostname);

export const isStrictLoopbackEntry = (url: URL, enabled: boolean) =>
  enabled &&
  isLoopback(url.hostname) &&
  ["http:", "https:"].includes(url.protocol) &&
  url.pathname === strictPath;

export const requestStrictLoopbackAdmission = async (
  address: string,
): Promise<StrictAdmission> => {
  const entry = new URL(address);
  if (
    !isStrictLoopbackEntry(entry, true) ||
    entry.search ||
    entry.hash ||
    entry.username ||
    entry.password ||
    window.top !== window.self
  ) {
    throw new StrictError("The strict room requires a loopback page.");
  }
  const checkPage = () => {
    if (window.location.href !== address) {
      throw new StrictError(
        "The strict room was closed after the page address changed.",
      );
    }
    if (navigator.serviceWorker?.controller) {
      throw new StrictError(
        "Strict room admission is blocked by a service worker.",
      );
    }
  };

  checkPage();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    if (
      response.status !== 200 ||
      response.redirected ||
      response.headers
        .get("Content-Type")
        ?.split(";")[0]
        .trim()
        .toLowerCase() !== "application/json" ||
      !response.headers
        .get("Cache-Control")
        ?.split(",")
        .some((part) => part.trim().toLowerCase() === "no-store")
    ) {
      void response.body?.cancel().catch(() => {});
      throw new StrictError("Strict room admission is unavailable.");
    }
    const value: unknown = await readStrictJSON(response, 2048);
    if (
      !isStrictAdmission(value) ||
      !("version" in value) ||
      value.version !== 1 ||
      !("read" in value) ||
      value.read !== true ||
      typeof value.attest !== "boolean" ||
      typeof value.write !== "boolean" ||
      Object.keys(value).length !== admissionFields.length ||
      !admissionFields.every((field) => Object.hasOwn(value, field))
    ) {
      throw new StrictError("Invalid strict room admission.");
    }
    controller.signal.throwIfAborted();
    checkPage();
    const { room, epoch, target, bearer, key, attest, write } = value;
    return { room, epoch, target, bearer, key, attest, write };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new StrictError("Strict room admission timed out.");
    }
    throw error instanceof StrictError
      ? error
      : new StrictError("Strict room admission is unavailable.");
  } finally {
    clearTimeout(timer);
  }
};
