import { webcrypto } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import {
  isStrictLoopbackEntry,
  requestStrictLoopbackAdmission,
} from "../collab/strict/loopbackAdmission";

import { StrictProtocol, strictWorkerNotice } from "../collab/strict/protocol";

const grant = {
  version: 1,
  room: "1".repeat(20),
  epoch: "2".repeat(20),
  target: "loopback-reader",
  bearer: "a".repeat(43),
  key: "b".repeat(22),
  read: true,
  attest: false,
  write: false,
};

const enter = () => {
  window.history.replaceState({}, "", "/strict-room");
  return window.location.href;
};

const response = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

afterEach(() => {
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("the configured exact path requires a loopback host", () => {
  expect(
    isStrictLoopbackEntry(new URL("http://127.0.0.1:8080/strict-room"), true),
  ).toBe(true);
  expect(
    isStrictLoopbackEntry(new URL("http://localhost/strict-room"), false),
  ).toBe(false);
  expect(
    isStrictLoopbackEntry(new URL("http://localhost/strict-room/"), true),
  ).toBe(false);
  expect(
    isStrictLoopbackEntry(
      new URL("https://localhost.example/strict-room"),
      true,
    ),
  ).toBe(false);
});

test("admission uses a no-store same-origin POST and returns explicit scopes", async () => {
  const fetch = vi.fn().mockResolvedValue(response(grant));
  vi.stubGlobal("fetch", fetch);
  expect(await requestStrictLoopbackAdmission(enter())).toEqual({
    room: grant.room,
    epoch: grant.epoch,
    target: grant.target,
    bearer: grant.bearer,
    key: grant.key,
    attest: false,
    write: false,
  });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "/strict-room/admission",
    expect.objectContaining({
      method: "POST",
      body: "{}",
      credentials: "same-origin",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
    }),
  );
});

test.each([
  ["authorization", () => response(grant, 403)],
  ["invalid role", () => response({ ...grant, write: "true" })],
  ["unknown field", () => response({ ...grant, expiresAt: 0 })],
  ["oversize", () => response({ ...grant, key: "b".repeat(3000) })],
  [
    "cacheable",
    () =>
      new Response(JSON.stringify(grant), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "max-age=60",
        },
      }),
  ],
  [
    "redirect",
    () => new Response(null, { status: 302, headers: { Location: "/" } }),
  ],
])("rejects %s without a follow-up request", async (_name, makeResponse) => {
  const fetch = vi.fn().mockResolvedValue(makeResponse());
  vi.stubGlobal("fetch", fetch);
  await expect(requestStrictLoopbackAdmission(enter())).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("a controlled page makes no admission request", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("navigator", { serviceWorker: { controller: {} } });
  await expect(requestStrictLoopbackAdmission(enter())).rejects.toThrow(
    "service worker",
  );
  expect(fetch).not.toHaveBeenCalled();
});

test("the admission deadline aborts the sole request", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(
    (_path: string, options: RequestInit) =>
      new Promise((_resolve, reject) => {
        options.signal!.addEventListener("abort", () =>
          reject(options.signal!.reason),
        );
      }),
  );
  vi.stubGlobal("fetch", fetch);
  const rejected = expect(
    requestStrictLoopbackAdmission(enter()),
  ).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(3000);
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("a controller detected before its event blocks authenticated requests", async () => {
  const worker = { controller: null as object | null };
  const fetch = vi.fn().mockResolvedValueOnce(response(grant));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("navigator", { serviceWorker: worker });
  const admission = await requestStrictLoopbackAdmission(enter());
  const protocol = new StrictProtocol(
    admission,
    () => true,
    () => !worker.controller,
  );

  worker.controller = {};
  await expect(protocol.readHead(new AbortController().signal)).rejects.toThrow(
    strictWorkerNotice,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe("/strict-room/admission");
});
