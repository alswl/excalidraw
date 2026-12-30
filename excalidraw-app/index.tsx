import "./env";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import ExcalidrawApp from "./App";
import type {
  StrictAdmission,
  TakeStrictAdmission,
} from "./collab/strict/protocol";
import {
  isLoopback,
  isStrictLoopbackEntry,
  requestStrictLoopbackAdmission,
} from "./collab/strict/loopbackAdmission";
import { registerSW } from "virtual:pwa-register";

import "../excalidraw-app/sentry";
window.__EXCALIDRAW_SHA__ = import.meta.env.VITE_APP_GIT_SHA;
const rootElement = document.getElementById("root")!;
const root = createRoot(rootElement);
const address = window.location.href;
const mount = (
  takeStrictAdmission?: TakeStrictAdmission,
  strictLoopback = false,
) => {
  root.render(
    <StrictMode>
      <ExcalidrawApp
        takeStrictAdmission={takeStrictAdmission}
        strictAddress={takeStrictAdmission ? address : undefined}
        strictLoopback={strictLoopback}
      />
    </StrictMode>,
  );
};

const once = (grant: StrictAdmission): TakeStrictAdmission => {
  let admission: StrictAdmission | undefined = grant;
  return () => {
    const value = admission;
    admission = undefined;
    return value;
  };
};

if (
  isStrictLoopbackEntry(
    new URL(address),
    import.meta.env.VITE_APP_ENABLE_STRICT_LOOPBACK_ADMISSION === "true",
  )
) {
  void requestStrictLoopbackAdmission(address).then(
    (admission) => mount(once(admission), true),
    (error: unknown) =>
      mount(() => {
        throw error;
      }, true),
  );
} else {
  // Retain the existing development-only fixture.
  const runtime = window as Window & {
    __EXCALIDRAW_STRICT_ADMISSION__?: StrictAdmission;
  };
  if (
    import.meta.env.DEV &&
    isLoopback(location.hostname) &&
    Object.hasOwn(runtime, "__EXCALIDRAW_STRICT_ADMISSION__")
  ) {
    const admission = runtime.__EXCALIDRAW_STRICT_ADMISSION__;
    delete runtime.__EXCALIDRAW_STRICT_ADMISSION__;
    mount(admission ? once(admission) : () => undefined);
  } else {
    registerSW();
    mount();
  }
}
