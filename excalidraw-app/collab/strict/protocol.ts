export type StrictAdmission = Readonly<{
  room: string;
  epoch: string;
  target: string;
  bearer: string;
  key: string;
  // The existing development fixture may omit scopes. Loopback admission cannot.
  attest?: boolean;
  write?: boolean;
}>;

export type TakeStrictAdmission = () => StrictAdmission | undefined;

type Root = { epoch: string; revision: number; sealed: string };
type Commit = {
  id: string;
  epoch: string;
  revision: number;
  digest: string;
  proposal: string;
};

type WriteHead = {
  revision: number;
  proposal: string;
  raw: string;
  ticket: string;
  expiresAt: number;
};

type LabelIntent = { id: string; digest: string; labelID: string };

type WriteCandidate = {
  ticket: string;
  base_revision: number;
  base_proposal: string;
  commit: Root & { id: string; digest: string; outcome: string };
};

type Snapshot = { root: Root; commit?: Commit; actor?: string };

const roomID = /^[0-9a-f]{20}$/;
const name = /^[A-Za-z0-9_-]{1,64}$/;
const digest = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxResponseBytes = 1024 * 1024;

export const isStrictAdmission = (input: unknown): input is StrictAdmission => {
  if (!input || typeof input !== "object") {
    return false;
  }
  const { room, epoch, target, bearer, key } =
    input as Partial<StrictAdmission>;
  return (
    typeof room === "string" &&
    roomID.test(room) &&
    typeof epoch === "string" &&
    roomID.test(epoch) &&
    typeof target === "string" &&
    name.test(target) &&
    typeof bearer === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(bearer) &&
    typeof key === "string" &&
    /^[A-Za-z0-9_-]{22}$/.test(key)
  );
};

export class StrictError extends Error {}

export const strictWorkerNotice =
  "The strict room was closed after a service worker took control.";

export class StrictTransportError extends Error {}
const transportFailure = () =>
  new StrictTransportError(
    "The strict room connection is temporarily unavailable.",
  );

const rejectedResponse = async (response: Response, message: string) => {
  await response.body?.cancel().catch(() => {});
  if (
    response.status === 408 ||
    response.status === 429 ||
    response.status >= 500
  ) {
    throw transportFailure();
  }
  if (response.status === 401 || response.status === 403) {
    throw new StrictError("Strict room authorization was rejected.");
  }
  throw new StrictError(message);
};

export const decodeBase64 = (data: string) =>
  Uint8Array.from(atob(data), (value) => value.charCodeAt(0));

const encodeBase64 = (data: Uint8Array) =>
  btoa(Array.from(data, (value) => String.fromCharCode(value)).join(""));

const sha256 = async (data: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

export const readStrictJSON = async (
  response: Response,
  maxBytes = maxResponseBytes,
) => {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new StrictError("Invalid strict room response.");
  }
  let received = 0;
  let text = "";
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw transportFailure();
      });
      if (done) {
        return JSON.parse(text + utf8.decode());
      }
      received += value.byteLength;
      if (received > maxBytes) {
        throw new StrictError("Strict room response exceeds its size limit.");
      }
      text += utf8.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
};

export class StrictProtocol {
  readonly canWrite: boolean;
  readonly canAttest: boolean;
  #bearer: string;
  #key: Promise<CryptoKey>;
  #intentKey: () => Promise<CryptoKey>;
  private readonly path: string;
  private readonly room: string;
  private readonly epoch: string;
  private readonly target: string;

  constructor(
    admission: StrictAdmission,
    private guardAddress: () => boolean,
    private guardWorker?: () => boolean,
  ) {
    const { room, epoch, target, bearer, key } = admission;
    if (!isStrictAdmission(admission)) {
      throw new StrictError("Invalid strict room admission.");
    }
    this.canWrite = admission.write ?? true;
    this.canAttest = admission.attest ?? true;
    this.room = room;
    this.epoch = epoch;
    this.target = target;
    this.#bearer = bearer;
    this.path = `/agent/v1/rooms/${room}/browser/${target}`;
    const bytes = decodeBase64(key.replace(/-/g, "+").replace(/_/g, "/"));
    this.#key = crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
    this.#intentKey = () =>
      crypto.subtle
        .importKey("raw", bytes, "HKDF", false, ["deriveKey"])
        .then((keyMaterial) =>
          crypto.subtle.deriveKey(
            {
              name: "HKDF",
              hash: "SHA-256",
              salt: new Uint8Array(),
              info: encoder.encode(`agent-room/v1/intent/${room}/${epoch}`),
            },
            keyMaterial,
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
          ),
        );
  }

  private context(revision: number) {
    return `agent-room/v1/${this.room}/${this.epoch}/${revision}`;
  }

  private async request(suffix: string, signal: AbortSignal, body?: object) {
    if (!this.guardAddress()) {
      throw new StrictError(
        "The strict room was closed after the address changed.",
      );
    }
    if (this.guardWorker?.() === false) {
      throw new StrictError(strictWorkerNotice);
    }
    signal.throwIfAborted();
    const response = await fetch(this.path + suffix, {
      method: body ? "PUT" : "GET",
      headers: {
        Authorization: `Bearer ${this.#bearer}`,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "manual",
      mode: "same-origin",
      signal,
    }).catch(() => {
      throw transportFailure();
    });
    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel().catch(() => {});
      throw new StrictError("Unexpected strict room redirect.");
    }
    return response;
  }

  async readHead(signal: AbortSignal) {
    const response = await this.request("/head", signal);
    if (!response.ok) {
      await rejectedResponse(response, "Strict room head is unavailable.");
    }
    const snapshot: Snapshot = await readStrictJSON(response);
    if (
      snapshot.root?.epoch !== this.epoch ||
      !Number.isSafeInteger(snapshot.root.revision) ||
      snapshot.root.revision <= 0
    ) {
      throw new StrictError("Strict room epoch or revision does not match.");
    }
    const sealed = decodeBase64(snapshot.root.sealed);
    const proposal = await sha256(sealed);
    const data = await this.open(
      this.context(snapshot.root.revision),
      sealed,
    ).catch(() => {
      throw new StrictError("Strict room head authentication failed.");
    });
    let { commit, actor } = snapshot;
    if (!commit && this.canAttest) {
      const actorResponse = await this.request(
        "/actor-applications/head",
        signal,
      );
      if (actorResponse.ok) {
        const actorHead: Snapshot = await readStrictJSON(actorResponse);
        // A head change between the two reads does not establish provenance.
        if (
          actorHead.root?.epoch === this.epoch &&
          actorHead.root.revision === snapshot.root.revision &&
          actorHead.root.sealed === snapshot.root.sealed
        ) {
          ({ commit, actor } = actorHead);
          if (!commit || !actor || !roomID.test(actor)) {
            throw new StrictError("Invalid strict actor commit.");
          }
        }
      } else if (actorResponse.status === 404) {
        await actorResponse.body?.cancel();
      } else {
        await rejectedResponse(
          actorResponse,
          "Strict actor head is unavailable.",
        );
      }
    }
    if (
      commit &&
      (commit.epoch !== this.epoch ||
        commit.revision !== snapshot.root.revision ||
        commit.proposal !== proposal ||
        !name.test(commit.id) ||
        !digest.test(commit.digest))
    ) {
      throw new StrictError(
        "Strict Agent commit does not match the authenticated head.",
      );
    }
    return {
      raw: decoder.decode(data),
      revision: snapshot.root.revision,
      proposal,
      provenance: this.canAttest && commit ? { commit, actor } : undefined,
    };
  }

  private async open(context: string, sealed: Uint8Array) {
    return crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: sealed.slice(0, 12),
        additionalData: encoder.encode(context),
        tagLength: 128,
      },
      await this.#key,
      sealed.slice(12),
    );
  }

  private async seal(context: string, plaintext: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: encoder.encode(context),
          tagLength: 128,
        },
        await this.#key,
        encoder.encode(plaintext),
      ),
    );
    const sealed = new Uint8Array(iv.length + ciphertext.length);
    sealed.set(iv);
    sealed.set(ciphertext, iv.length);
    return encodeBase64(sealed);
  }

  async readWriteHead(signal: AbortSignal): Promise<WriteHead> {
    if (!this.canWrite) {
      throw new StrictError("The strict room grant is read-only.");
    }
    const head = await this.request("/writes/head", signal);
    if (!head.ok) {
      await rejectedResponse(
        head,
        "Strict room write authorization is unavailable.",
      );
    }
    const {
      ticket,
      root,
      expires_at: expiry,
    }: {
      ticket: string;
      root: Root;
      expires_at: string;
    } = await readStrictJSON(head);
    const expiresAt = Date.parse(expiry);
    if (
      root?.epoch !== this.epoch ||
      !Number.isSafeInteger(root.revision + 1) ||
      root.revision < 1 ||
      !/^[A-Za-z0-9_-]{43}$/.test(ticket) ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now()
    ) {
      throw new StrictError("Invalid or expired strict room write ticket.");
    }
    const sealed = decodeBase64(root.sealed);
    const data = await this.open(this.context(root.revision), sealed).catch(
      () => {
        throw new StrictError("Strict room write head authentication failed.");
      },
    );
    return {
      revision: root.revision,
      proposal: await sha256(sealed),
      raw: decoder.decode(data),
      ticket,
      expiresAt,
    };
  }

  async createLabelIntent(label: {
    id: string;
    originalText: string;
  }): Promise<LabelIntent> {
    const id = crypto.randomUUID();
    // Match the Go helper's typed browser-writer batch encoding.
    const intent = JSON.stringify({
      browser_writer: this.target,
      batch: {
        protocol: 1,
        id,
        ops: [{ op: "set-text", id: label.id, text: label.originalText }],
      },
    }).replace(
      /[<>&\u2028\u2029]/g,
      (value) => `\\u${value.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    const intentDigest = Array.from(
      new Uint8Array(
        await crypto.subtle.sign(
          "HMAC",
          await this.#intentKey(),
          encoder.encode(`${intent}\n`),
        ),
      ),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    return { id, digest: intentDigest, labelID: label.id };
  }

  async prepareLabel(base: WriteHead, intent: LabelIntent, raw: string) {
    const revision = base.revision + 1;
    const context = this.context(revision);
    const sealed = await this.seal(context, raw);
    const proposal = await sha256(decodeBase64(sealed));
    const outcome = await this.seal(
      `${context}/outcome/${intent.id}/${intent.digest}/${proposal}/browser-writer/${this.target}`,
      JSON.stringify({ ids: {}, affected: [intent.labelID] }),
    );
    const candidate: WriteCandidate = {
      ticket: base.ticket,
      base_revision: base.revision,
      base_proposal: base.proposal,
      commit: {
        id: intent.id,
        digest: intent.digest,
        epoch: this.epoch,
        revision,
        sealed,
        outcome,
      },
    };
    if (
      encoder.encode(JSON.stringify(candidate)).byteLength > maxResponseBytes
    ) {
      throw new StrictError("Strict label write exceeds the size limit.");
    }
    return candidate;
  }

  private async matchesWrite(response: Response, candidate: WriteCandidate) {
    const { target, receipt, outcome } = await readStrictJSON(response);
    const expected = candidate.commit;
    return (
      target === this.target &&
      receipt?.id === expected.id &&
      receipt.epoch === expected.epoch &&
      receipt.revision === expected.revision &&
      receipt.digest === expected.digest &&
      outcome === expected.outcome &&
      receipt.proposal === (await sha256(decodeBase64(expected.sealed)))
    );
  }

  async submitLabel(candidate: WriteCandidate, signal: AbortSignal) {
    if (!this.canWrite) {
      return "rejected";
    }
    const response = await this.request("/writes", signal, candidate);
    if (response.ok) {
      return (await this.matchesWrite(response, candidate))
        ? "committed"
        : "unknown";
    }
    const { code } = await readStrictJSON(response);
    if (response.status === 409 && code === "HEAD_MOVED") {
      return "head_moved";
    }
    return [
      "UNSYNCED",
      "SESSION_EXPIRED",
      "ACCESS_DENIED",
      "INVALID_INPUT",
      "LIMIT_EXCEEDED",
    ].includes(code) &&
      response.status >= 400 &&
      response.status < 500
      ? "rejected"
      : "unknown";
  }

  async recoverLabel(candidate: WriteCandidate, signal: AbortSignal) {
    if (!this.canWrite) {
      return false;
    }
    const response = await this.request(
      `/writes/requests/${candidate.commit.id}`,
      signal,
    );
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    return this.matchesWrite(response, candidate);
  }

  // After reload only the request ID remains. A separately admitted
  // writer can authenticate its original outcome without recreating a PUT.
  async recoverStoredLabel(request: string, signal: AbortSignal) {
    if (!this.canWrite) {
      return false;
    }
    const response = await this.request(`/writes/requests/${request}`, signal);
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const { target, receipt, outcome } = await readStrictJSON(response);
    if (
      target !== this.target ||
      receipt?.id !== request ||
      receipt.epoch !== this.epoch ||
      !Number.isSafeInteger(receipt.revision) ||
      receipt.revision <= 1 ||
      !digest.test(receipt.digest) ||
      !digest.test(receipt.proposal) ||
      typeof outcome !== "string"
    ) {
      return false;
    }
    const context = `${this.context(receipt.revision)}/outcome/${request}/${
      receipt.digest
    }/${receipt.proposal}/browser-writer/${this.target}`;
    const result = JSON.parse(
      decoder.decode(await this.open(context, decodeBase64(outcome))),
    );
    return (
      Array.isArray(result.affected) &&
      result.affected.length === 1 &&
      typeof result.affected[0] === "string" &&
      result.affected[0].length > 0
    );
  }

  async attest(
    provenance: NonNullable<
      Awaited<ReturnType<StrictProtocol["readHead"]>>["provenance"]
    >,
    assets: "ready" | "none",
    signal: AbortSignal,
  ) {
    if (!this.canAttest) {
      return false;
    }
    const { commit, actor } = provenance;
    const suffix = actor ? `/agent-actor/${actor}` : "";
    const context = `${this.context(commit.revision)}/browser-apply/${
      this.target
    }/${commit.id}/${commit.digest}/${commit.proposal}${suffix}`;
    const path = actor
      ? `/actor-applications/${actor}/requests/${commit.id}`
      : `/applications/${commit.id}`;
    const result = await this.request(path, signal, {
      commit,
      sealed: await this.seal(
        context,
        JSON.stringify({ scene: "applied", assets }),
      ),
    });
    if (!result.ok && result.status !== 409) {
      await rejectedResponse(
        result,
        "Strict application evidence was not recorded.",
      );
    }
    await result.body?.cancel();
    return result.ok;
  }
}
