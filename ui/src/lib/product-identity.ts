// ★ What every version surface shows, in one place: the client first, Núcleo next, OpenClaw last.
//
// The client (the Núcleo app on the desktop, the phone or Android) publishes its own identity on a read-only
// global before this page runs (__NUCLEO_CLIENT_IDENTITY__, owned by the client's
// core/spec/client-identity.json). The gateway's identity is read from the live connection's
// hello, never from a value captured at page load, so a gateway update shows on the next reconnect.
// This page then publishes that live gateway identity back on __NUCLEO_GATEWAY_IDENTITY__, which a
// client reads for its own About, so the client never carries a bundled copy of it either.
//
// OpenClaw is the pinned upstream release this build runs; it is shown, always after ours, and
// only our SHAs are shown.
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ControlUiBuildInfo } from "../build-info-types.ts";

export const CLIENT_IDENTITY_GLOBAL = "__NUCLEO_CLIENT_IDENTITY__";
export const GATEWAY_IDENTITY_GLOBAL = "__NUCLEO_GATEWAY_IDENTITY__";
// Dispatched on the target after every publish. The hello can reach this page before its store
// runs (the early connection is adopted later), so a client that reads the identity when the
// socket connects can read the previous one, or none; it reads it when it hears this instead.
export const GATEWAY_IDENTITY_EVENT = "nucleo:gateway-identity";
export const PRODUCT_NAME = "Núcleo";
export const UPSTREAM_NAME = "OpenClaw";

const COMMIT = /^[0-9a-f]{7,40}$/u;
const MAX_TEXT = 64;

/** The client the page runs inside, as that client describes itself. */
export type ClientIdentity = Readonly<{
  product: string;
  client: string;
  version: string;
  commit: string | null;
  dirty: boolean;
}>;

/** One running artifact of ours: the Núcleo version, our commit, and the OpenClaw release it runs. */
export type NucleoIdentity = Readonly<{
  version: string | null;
  commit: string | null;
  builtAt: string | null;
  openclawVersion: string | null;
}>;

export type NucleoClientEntry = Readonly<{
  id: string;
  previousIds: readonly string[];
  minVersion: string;
  capabilities: readonly string[];
  installUrl: string;
  releasesUrl: string;
}>;

/** The fields of hello-ok.server this module reads. */
export type HelloServerIdentity = {
  version?: string | null;
  nucleoVersion?: string | null;
  commit?: string | null;
  builtAt?: string | null;
  clients?: readonly NucleoClientEntry[] | null;
};

function text(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_TEXT ? trimmed : null;
}

function commit(value: unknown): string | null {
  const raw = text(value)?.toLowerCase() ?? null;
  return raw && COMMIT.test(raw) ? raw : null;
}

/** The client's published identity, or null in a plain browser or when the global is malformed. */
export function readClientIdentity(source: object = globalThis): ClientIdentity | null {
  const record: unknown = Reflect.get(source, CLIENT_IDENTITY_GLOBAL);
  if (!isRecord(record)) {
    return null;
  }
  const product = text(record.product);
  const client = text(record.client);
  const version = text(record.version);
  if (!product || !client || !version) {
    return null;
  }
  return { product, client, version, commit: commit(record.commit), dirty: record.dirty === true };
}

/** The web app this page is: the artifact the gateway served, as it was built. */
export function webAppIdentity(info: ControlUiBuildInfo): NucleoIdentity {
  return {
    version: info.nucleoVersion,
    commit: info.commit,
    builtAt: info.builtAt,
    openclawVersion: info.version,
  };
}

/** The gateway on the other end of the live connection, read from its current hello. */
export function gatewayIdentity(server: HelloServerIdentity | null | undefined): NucleoIdentity {
  return {
    version: text(server?.nucleoVersion),
    commit: commit(server?.commit),
    builtAt: text(server?.builtAt),
    openclawVersion: text(server?.version),
  };
}

export function clientEntry(
  server: HelloServerIdentity | null | undefined,
  client: ClientIdentity | null,
): NucleoClientEntry | null {
  if (!client) {
    return null;
  }
  return (
    server?.clients?.find(
      (entry) => entry.id === client.client || entry.previousIds.includes(client.client),
    ) ?? null
  );
}

/** `Núcleo 0.0.1-dev.142`, or `OpenClaw 2026.12.12` for a build that carries no Núcleo version. */
export function nucleoLabel(identity: NucleoIdentity): string | null {
  if (identity.version) {
    return `${PRODUCT_NAME} ${identity.version}`;
  }
  return identity.openclawVersion ? `${UPSTREAM_NAME} ${identity.openclawVersion}` : null;
}

/**
 * What the client is called on a version surface. A client that shares the product name (the Núcleo
 * app) is called the app, so a line naming both it and the gateway never reads Núcleo twice; a client
 * with a name of its own keeps it. Old and new client ids read alike, since only the product decides.
 */
export function clientName(identity: ClientIdentity): string {
  return identity.product === PRODUCT_NAME ? `${identity.product} app` : identity.product;
}

/** `Núcleo app 0.0.1-dev.440`. */
export function clientLabel(identity: ClientIdentity): string {
  return `${clientName(identity)} ${identity.version}`;
}

/** `OpenClaw 2026.12.12`, the secondary line. */
export function upstreamLabel(identity: NucleoIdentity): string | null {
  return identity.openclawVersion ? `${UPSTREAM_NAME} ${identity.openclawVersion}` : null;
}

/** A commit as the surfaces show it. */
export function shortCommit(value: string | null, length = 7): string | null {
  return value ? value.slice(0, length) : null;
}

/**
 * The one-line label: the client, then Núcleo. The gateway's live identity wins over the web app's
 * built one, because it is what is running now; the web app's stands in while disconnected.
 */
export function productLabel(params: {
  client: ClientIdentity | null;
  gateway: NucleoIdentity;
  webApp: NucleoIdentity;
}): string | null {
  const ours =
    nucleoLabel(params.gateway.version ? params.gateway : params.webApp) ??
    nucleoLabel(params.gateway);
  return (
    [params.client ? clientLabel(params.client) : null, ours]
      .filter((part): part is string => Boolean(part))
      .join(" · ") || null
  );
}

/** What a client reads for its own About: the live gateway and the web app it served. */
export type PublishedGatewayIdentity = Readonly<{
  product: string;
  gateway: NucleoIdentity;
  webApp: NucleoIdentity;
  client: NucleoClientEntry | null;
}>;

/**
 * Publish the live gateway identity for the client. Replaced on every hello, so it is never a copy
 * captured at load; frozen so a reader gets one consistent snapshot.
 */
export function publishGatewayIdentity(
  identity: { gateway: NucleoIdentity; webApp: NucleoIdentity; client: NucleoClientEntry | null },
  target: object = globalThis,
): PublishedGatewayIdentity {
  const { client } = identity;
  const published: PublishedGatewayIdentity = Object.freeze({
    product: PRODUCT_NAME,
    gateway: Object.freeze({ ...identity.gateway }),
    webApp: Object.freeze({ ...identity.webApp }),
    client: client
      ? Object.freeze({
          ...client,
          previousIds: Object.freeze([...client.previousIds]),
          capabilities: Object.freeze([...client.capabilities]),
        })
      : null,
  });
  Object.defineProperty(target, GATEWAY_IDENTITY_GLOBAL, {
    value: published,
    writable: false,
    enumerable: false,
    configurable: true,
  });
  const events = target as Partial<EventTarget>;
  if (typeof events.dispatchEvent === "function" && typeof Event === "function") {
    events.dispatchEvent(new Event(GATEWAY_IDENTITY_EVENT));
  }
  return published;
}
