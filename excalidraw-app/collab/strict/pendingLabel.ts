// Tab-scoped recovery metadata contains only the random request ID.
const key = "excalidraw.strict.pending-label";
const requestID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const pendingLabelNotice = (request: string) =>
  `Strict label result is unconfirmed for request ${request}.`;

export const readPendingLabel = () => {
  try {
    const value = window.sessionStorage.getItem(key);
    return value && requestID.test(value) ? value : null;
  } catch {
    return null;
  }
};

export const reservePendingLabel = (request: string) => {
  try {
    const storage = window.sessionStorage;
    if (!requestID.test(request) || storage.getItem(key) !== null) {
      return false;
    }
    storage.setItem(key, request);
    return true;
  } catch {
    return false;
  }
};

export const clearPendingLabel = (request: string) => {
  try {
    const storage = window.sessionStorage;
    if (storage.getItem(key) === request) {
      storage.removeItem(key);
    }
  } catch {
    // Keep the recovery record if storage is unavailable.
  }
};
