export type StrictAdmission = Readonly<{
  room: string;
  epoch: string;
  target: string;
  bearer: string;
  key: string;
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

type Snapshot = { root: Root; commit?: Commit; actor?: string };

const roomID = /^[0-9a-f]{20}$/;
const name = /^[A-Za-z0-9_-]{1,64}$/;
const digest = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxResponseBytes = 1024 * 1024;

export class StrictError extends Error {}

export const decodeBase64 = (data: string) =>
  Uint8Array.from(atob(data), (value) => value.charCodeAt(0));

const encodeBase64 = (data: Uint8Array) =>
  btoa(Array.from(data, (value) => String.fromCharCode(value)).join(""));

const sha256 = async (data: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

const readJSON = async (response: Response) => {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new StrictError("Invalid strict room response.");
  }
  let received = 0;
  let text = "";
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return JSON.parse(text + utf8.decode());
      }
      received += value.byteLength;
      if (received > maxResponseBytes) {
        throw new StrictError("Strict room response exceeds its size limit.");
      }
      text += utf8.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
};

export class StrictProtocol {
  #bearer: string;
  #key: Promise<CryptoKey>;
  private readonly path: string;
  private readonly room: string;
  private readonly epoch: string;
  private readonly target: string;

  constructor(admission: StrictAdmission) {
    const { room, epoch, target, bearer, key } = admission;
    if (
      !roomID.test(room) ||
      !roomID.test(epoch) ||
      !name.test(target) ||
      !/^[A-Za-z0-9_-]{43}$/.test(bearer) ||
      !/^[A-Za-z0-9_-]{22}$/.test(key)
    ) {
      throw new StrictError("Invalid strict room admission.");
    }
    this.room = room;
    this.epoch = epoch;
    this.target = target;
    this.#bearer = bearer;
    this.path = `/agent/v1/rooms/${room}/browser/${target}`;
    this.#key = crypto.subtle.importKey(
      "raw",
      decodeBase64(key.replace(/-/g, "+").replace(/_/g, "/")),
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );
  }

  private context(revision: number) {
    return `agent-room/v1/${this.room}/${this.epoch}/${revision}`;
  }

  private request(
    suffix: string,
    signal: AbortSignal,
    body?: { commit: Commit; sealed: string },
  ) {
    return fetch(this.path + suffix, {
      method: body ? "PUT" : "GET",
      headers: {
        Authorization: `Bearer ${this.#bearer}`,
        ...(body && { "Content-Type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      mode: "same-origin",
      signal,
    });
  }

  async readHead(signal: AbortSignal) {
    const response = await this.request("/head", signal);
    if (!response.ok) {
      throw new StrictError("Strict room head is unavailable.");
    }
    const snapshot: Snapshot = await readJSON(response);
    if (
      snapshot.root?.epoch !== this.epoch ||
      !Number.isSafeInteger(snapshot.root.revision) ||
      snapshot.root.revision <= 0
    ) {
      throw new StrictError("Strict room epoch or revision does not match.");
    }
    const sealed = decodeBase64(snapshot.root.sealed);
    const proposal = await sha256(sealed);
    const data = await crypto.subtle
      .decrypt(
        {
          name: "AES-GCM",
          iv: sealed.slice(0, 12),
          additionalData: encoder.encode(this.context(snapshot.root.revision)),
          tagLength: 128,
        },
        await this.#key,
        sealed.slice(12),
      )
      .catch(() => {
        throw new StrictError("Strict room head authentication failed.");
      });
    let { commit, actor } = snapshot;
    if (!commit) {
      const actorResponse = await this.request(
        "/actor-applications/head",
        signal,
      );
      if (actorResponse.ok) {
        const actorHead: Snapshot = await readJSON(actorResponse);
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
      } else if (actorResponse.status !== 404) {
        throw new StrictError("Strict actor head is unavailable.");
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
      provenance: commit && { commit, actor },
    };
  }

  async attest(
    provenance: NonNullable<
      Awaited<ReturnType<StrictProtocol["readHead"]>>["provenance"]
    >,
    assets: "ready" | "none",
    signal: AbortSignal,
  ) {
    const { commit, actor } = provenance;
    const suffix = actor ? `/agent-actor/${actor}` : "";
    const context = `${this.context(commit.revision)}/browser-apply/${
      this.target
    }/${commit.id}/${commit.digest}/${commit.proposal}${suffix}`;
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
        encoder.encode(JSON.stringify({ scene: "applied", assets })),
      ),
    );
    const sealed = new Uint8Array(iv.length + ciphertext.length);
    sealed.set(iv);
    sealed.set(ciphertext, iv.length);
    const path = actor
      ? `/actor-applications/${actor}/requests/${commit.id}`
      : `/applications/${commit.id}`;
    const result = await this.request(path, signal, {
      commit,
      sealed: encodeBase64(sealed),
    });
    await result.body?.cancel();
    if (result.status === 409) {
      return false;
    }
    if (!result.ok) {
      throw new StrictError("Strict application evidence was not recorded.");
    }
    return true;
  }
}
