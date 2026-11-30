import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { z } from "zod";

// The fetch transport of the CIMD plugin, for client metadata documents and their `jwks_uri`. The plugin requires a
// transport that resolves the hostname once, rejects RFC 6890 special-use addresses, connects to the address it
// validated, and does not follow redirects. Workers `fetch()` resolves names itself and cannot be pinned, so this
// transport resolves over DNS over HTTPS and opens a TLS socket to the validated address.
// Only the hosts of the supported assistants are reachable (docs/assistant-integration.md).

export const METADATA_HOSTS: ReadonlySet<string> = new Set(["claude.ai", "chatgpt.com"]);
const DOH_URL: string = "https://cloudflare-dns.com/dns-query";
const MAX_RESPONSE_BYTES: number = 64 * 1024;
const TIMEOUT_MS: number = 5_000;

export interface MetadataSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}

export interface MetadataNetwork {
  // All A and AAAA answers for the name, from one resolution.
  resolve(hostname: string, signal: AbortSignal): Promise<string[]>;
  // A TLS connection to `address` that verifies the certificate for `hostname`.
  connect(address: string, hostname: string): Promise<MetadataSocket>;
}

const dohAnswerSchema = z.object({
  Status: z.number(),
  Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional(),
});

const DNS_A: number = 1;
const DNS_AAAA: number = 28;

async function resolveOverHttps(hostname: string, signal: AbortSignal): Promise<string[]> {
  const answers: string[][] = await Promise.all(
    [DNS_A, DNS_AAAA].map(async (type: number): Promise<string[]> => {
      const url = `${DOH_URL}?name=${encodeURIComponent(hostname)}&type=${type}`;
      const response = await fetch(url, {
        headers: { Accept: "application/dns-json" },
        signal,
      });
      if (!response.ok) throw new TypeError("metadata hostname could not be resolved");
      const body = dohAnswerSchema.parse(await response.json());
      if (body.Status !== 0 && body.Status !== 3) throw new TypeError("metadata hostname could not be resolved");
      // CNAME records come first in the chain; only the address records of the final name count.
      return (body.Answer ?? []).filter((answer) => answer.type === type).map((answer) => answer.data);
    }),
  );
  return answers.flat();
}

// The runtime module exists only in workerd; the import waits until a fetch needs it.
async function connectPinned(address: string, hostname: string): Promise<MetadataSocket> {
  const { connect } = await import("cloudflare:sockets");
  const socket = connect({ hostname: address, port: 443 }, { secureTransport: "starttls", allowHalfOpen: false });
  return socket.startTls({ expectedServerHostname: hostname });
}

export const workersNetwork: MetadataNetwork = {
  resolve: resolveOverHttps,
  connect: connectPinned,
};

async function readBounded(readable: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let size: number = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new TypeError("metadata response is too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset: number = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

const HEAD_END: Uint8Array = new TextEncoder().encode("\r\n\r\n");

function headEndAt(bytes: Uint8Array, index: number): boolean {
  return HEAD_END.every((byte: number, offset: number): boolean => bytes[index + offset] === byte);
}

function indexOfHeadEnd(bytes: Uint8Array): number {
  for (let index = 0; index + HEAD_END.length <= bytes.length; index++) {
    if (headEndAt(bytes, index)) return index;
  }
  return -1;
}

// HTTP/1.0 keeps the response simple: no chunked encoding and no persistent connection, so the body ends at EOF.
export function parseResponse(bytes: Uint8Array, method: string): Response {
  const end: number = indexOfHeadEnd(bytes);
  if (end < 0) throw new TypeError("metadata response has no header end");
  const [statusLine, ...lines] = new TextDecoder().decode(bytes.subarray(0, end)).split("\r\n");
  const status = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/.exec(statusLine ?? "");
  const code: number = Number(status?.[1]);
  if (!status || code < 200 || code > 599) throw new TypeError("metadata response has an invalid status");
  const headers = new Headers();
  for (const line of lines) {
    const colon: number = line.indexOf(":");
    if (colon <= 0) throw new TypeError("metadata response has an invalid header");
    headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  if (headers.has("transfer-encoding")) throw new TypeError("metadata response uses a transfer encoding");
  const body: Uint8Array = bytes.subarray(end + HEAD_END.length);
  const length: string | null = headers.get("content-length");
  if (length !== null && Number(length) !== body.byteLength) throw new TypeError("metadata response is incomplete");
  const noBody: boolean = method === "HEAD" || code === 204 || code === 205 || code === 304;
  return new Response(noBody ? null : body.slice(), { status: code, headers });
}

export function clientMetadataFetch(network: MetadataNetwork = workersNetwork): ClientMetadataResourceFetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.port !== "" || url.username || url.password)
      throw new TypeError("metadata URL must be an HTTPS URL on the default port");
    if (!METADATA_HOSTS.has(url.hostname)) throw new TypeError("metadata host is not a supported assistant");
    if (request.method !== "GET" && request.method !== "HEAD")
      throw new TypeError("metadata transport supports only GET and HEAD");
    const signal: AbortSignal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    const addresses: string[] = await network.resolve(url.hostname, signal);
    if (addresses.length === 0) throw new TypeError("metadata hostname returned no DNS addresses");
    if (!addresses.every((address: string) => isPublicRoutableHost(address)))
      throw new TypeError("metadata hostname must resolve only to public-routable addresses");
    const socket: MetadataSocket = await network.connect(addresses[0], url.hostname);
    const abort = (): void => void socket.close().catch(() => undefined);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const writer = socket.writable.getWriter();
      await writer.write(
        new TextEncoder().encode(
          `${request.method} ${url.pathname}${url.search} HTTP/1.0\r\nHost: ${url.host}\r\n` +
            "Accept: application/json\r\nUser-Agent: StreamBullets\r\nConnection: close\r\n\r\n",
        ),
      );
      writer.releaseLock();
      const bytes: Uint8Array = await readBounded(socket.readable);
      signal.throwIfAborted();
      return parseResponse(bytes, request.method);
    } finally {
      signal.removeEventListener("abort", abort);
      await socket.close().catch(() => undefined);
    }
  };
}
