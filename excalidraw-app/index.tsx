import "./env";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import ExcalidrawApp from "./App";
import type { StrictAdmission } from "./collab/strict/protocol";
import { registerSW } from "virtual:pwa-register";

import "../excalidraw-app/sentry";
window.__EXCALIDRAW_SHA__ = import.meta.env.VITE_APP_GIT_SHA;
const rootElement = document.getElementById("root")!;
const root = createRoot(rootElement);
// The loopback launcher supplies a one-use in-memory grant before app startup.
const runtime = window as Window & {
  __EXCALIDRAW_STRICT_ADMISSION__?: StrictAdmission;
};
const strictFixture =
  import.meta.env.DEV &&
  ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname) &&
  Object.hasOwn(runtime, "__EXCALIDRAW_STRICT_ADMISSION__");
let admission = strictFixture
  ? runtime.__EXCALIDRAW_STRICT_ADMISSION__
  : undefined;
if (strictFixture) {
  delete runtime.__EXCALIDRAW_STRICT_ADMISSION__;
} else {
  registerSW();
}
const takeStrictAdmission = strictFixture
  ? () => {
      const value = admission;
      admission = undefined;
      return value;
    }
  : undefined;
root.render(
  <StrictMode>
    <ExcalidrawApp
      takeStrictAdmission={takeStrictAdmission}
      strictAddress={strictFixture ? window.location.href : undefined}
    />
  </StrictMode>,
);
