import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clientMetadataFetch,
  parseResponse,
  workersNetwork,
  type MetadataNetwork,
  type MetadataSocket,
} from "../app/server/client-metadata-fetch.server";

const sockets = vi.hoisted(() => ({
  calls: [] as unknown[][],
  tls: [] as unknown[],
}));
vi.mock("cloudflare:sockets", () => ({
  connect: (...args: unknown[]) => {
    sockets.calls.push(args);
    return {
      startTls: (options: unknown) => {
        sockets.tls.push(options);
        return { tls: options };
      },
    };
  },
}));

const URL_CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const encoder = new TextEncoder();

interface FakeNetwork extends MetadataNetwork {
  resolved: string[];
  connected: { address: string; hostname: string }[];
  written: string[];
  closed: number;
}

function fakeNetwork(addresses: string[], response: string | Uint8Array[]): FakeNetwork {
  const network: FakeNetwork = {
    resolved: [],
    connected: [],
    written: [],
    closed: 0,
    resolve: (hostname: string): Promise<string[]> => {
      network.resolved.push(hostname);
      return Promise.resolve(addresses);
    },
    connect: (address: string, hostname: string): Promise<MetadataSocket> => {
      network.connected.push({ address, hostname });
      const chunks: Uint8Array[] = typeof response === "string" ? [encoder.encode(response)] : response;
      return Promise.resolve({
        readable: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
        writable: new WritableStream<Uint8Array>({
          write(chunk) {
            network.written.push(new TextDecoder().decode(chunk));
          },
        }),
        close: (): Promise<void> => {
          network.closed += 1;
          return Promise.resolve();
        },
      });
    },
  };
  return network;
}

const DOCUMENT = JSON.stringify({ client_id: URL_CLAUDE });
const OK = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${DOCUMENT.length}\r\n\r\n${DOCUMENT}`;

afterEach(() => {
  vi.unstubAllGlobals();
  sockets.calls = [];
  sockets.tls = [];
});

describe("client metadata transport", () => {
  it("resolves once, connects to the validated address and verifies the hostname", async () => {
    const network = fakeNetwork(["160.79.104.10", "2607:6bc0::10"], OK);
    const response: Response = await clientMetadataFetch(network)(URL_CLAUDE);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ client_id: URL_CLAUDE });
    expect(network.resolved).toEqual(["claude.ai"]);
    expect(network.connected).toEqual([{ address: "160.79.104.10", hostname: "claude.ai" }]);
    expect(network.written.join("")).toBe(
      "GET /oauth/mcp-oauth-client-metadata HTTP/1.0\r\nHost: claude.ai\r\nAccept: application/json\r\n" +
        "User-Agent: StreamBullets\r\nConnection: close\r\n\r\n",
    );
    expect(network.closed).toBeGreaterThan(0);
  });

  it.each([
    ["a private address", ["10.0.0.5"]],
    ["loopback", ["127.0.0.1"]],
    ["the cloud metadata address", ["169.254.169.254"]],
    ["IPv6 loopback", ["::1"]],
    ["mapped IPv4 loopback", ["::ffff:127.0.0.1"]],
    ["one special-use address among public ones", ["160.79.104.10", "192.168.1.1"]],
    ["no address", []],
  ])("refuses %s without connecting", async (_name: string, addresses: string[]) => {
    const network = fakeNetwork(addresses, OK);
    await expect(clientMetadataFetch(network)(URL_CLAUDE)).rejects.toThrow(/address/);
    expect(network.resolved).toHaveLength(1);
    expect(network.connected).toEqual([]);
  });

  it.each([
    ["plain HTTP", "http://claude.ai/oauth/mcp-oauth-client-metadata"],
    ["another port", "https://claude.ai:8443/oauth/mcp-oauth-client-metadata"],
    ["credentials", "https://user:pass@claude.ai/oauth/mcp-oauth-client-metadata"],
    ["another host", "https://evil.example/client.json"],
    ["a subdomain", "https://evil.claude.ai/client.json"],
  ])("refuses %s before it resolves", async (_name: string, url: string) => {
    const network = fakeNetwork(["160.79.104.10"], OK);
    await expect(clientMetadataFetch(network)(url)).rejects.toThrow(TypeError);
    expect(network.resolved).toEqual([]);
  });

  it("refuses other methods", async () => {
    const network = fakeNetwork(["160.79.104.10"], OK);
    await expect(clientMetadataFetch(network)(URL_CLAUDE, { method: "POST", body: "x" })).rejects.toThrow(/GET/);
  });

  it("returns a redirect without following it", async () => {
    const network = fakeNetwork(
      ["160.79.104.10"],
      "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest\r\nContent-Length: 0\r\n\r\n",
    );
    const response: Response = await clientMetadataFetch(network)(URL_CLAUDE);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("http://169.254.169.254/latest");
    expect(network.connected).toHaveLength(1);
  });

  it("refuses a response larger than 64 KiB", async () => {
    const network = fakeNetwork(["160.79.104.10"], [encoder.encode("HTTP/1.1 200 OK\r\n\r\n"), new Uint8Array(65_536)]);
    await expect(clientMetadataFetch(network)(URL_CLAUDE)).rejects.toThrow(/too large/);
  });

  it("ends the connection when the request is aborted", async () => {
    const network = fakeNetwork(["160.79.104.10"], OK);
    const controller = new AbortController();
    controller.abort();
    await expect(clientMetadataFetch(network)(URL_CLAUDE, { signal: controller.signal })).rejects.toThrow();
    expect(network.closed).toBeGreaterThan(0);
  });
});

describe("response parsing", () => {
  const bytes = (text: string): Uint8Array => encoder.encode(text);

  it("parses headers and a body that ends at EOF", async () => {
    const response: Response = parseResponse(bytes("HTTP/1.0 200 OK\r\nX-A: 1\r\nX-A: 2\r\n\r\n{}"), "GET");
    expect(response.headers.get("X-A")).toBe("1, 2");
    expect(await response.text()).toBe("{}");
  });

  it("keeps a HEAD and a 304 without a body", () => {
    expect(parseResponse(bytes("HTTP/1.1 200 OK\r\n\r\n"), "HEAD").body).toBeNull();
    expect(parseResponse(bytes("HTTP/1.1 304 Not Modified\r\nETag: x\r\n\r\n"), "GET").body).toBeNull();
  });

  it.each([
    ["no header end", "HTTP/1.1 200 OK\r\n"],
    ["a status line of another protocol", "HTTP/2 200\r\n\r\n"],
    ["an informational status", "HTTP/1.1 101 Switching\r\n\r\n"],
    ["a header without a name", "HTTP/1.1 200 OK\r\n: x\r\n\r\n"],
    ["a transfer encoding", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"],
    ["a short body", "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n{}"],
  ])("refuses %s", (_name: string, text: string) => {
    expect(() => parseResponse(bytes(text), "GET")).toThrow(TypeError);
  });
});

describe("Workers network", () => {
  it("asks DNS over HTTPS for A and AAAA records and keeps only address records", async () => {
    const queries: string[] = [];
    vi.stubGlobal("fetch", (input: string): Promise<Response> => {
      const url = new URL(input);
      queries.push(url.searchParams.get("type") ?? "");
      return Promise.resolve(
        url.searchParams.get("type") === "1"
          ? Response.json({
              Status: 0,
              Answer: [
                { type: 5, data: "edge.example." },
                { type: 1, data: "160.79.104.10" },
              ],
            })
          : Response.json({
              Status: 0,
              Answer: [{ type: 28, data: "2607:6bc0::10" }],
            }),
      );
    });
    expect(await workersNetwork.resolve("claude.ai", new AbortController().signal)).toEqual([
      "160.79.104.10",
      "2607:6bc0::10",
    ]);
    expect(queries.sort()).toEqual(["1", "28"]);
  });

  it("treats a missing name as no address and a failed lookup as an error", async () => {
    vi.stubGlobal("fetch", (): Promise<Response> => Promise.resolve(Response.json({ Status: 3 })));
    expect(await workersNetwork.resolve("claude.ai", new AbortController().signal)).toEqual([]);
    vi.stubGlobal("fetch", (): Promise<Response> => Promise.resolve(Response.json({ Status: 2 })));
    await expect(workersNetwork.resolve("claude.ai", new AbortController().signal)).rejects.toThrow(/resolved/);
    vi.stubGlobal("fetch", (): Promise<Response> => Promise.resolve(new Response(null, { status: 502 })));
    await expect(workersNetwork.resolve("claude.ai", new AbortController().signal)).rejects.toThrow(/resolved/);
  });

  it("opens a TLS socket to the address that verifies the hostname", async () => {
    await workersNetwork.connect("160.79.104.10", "claude.ai");
    expect(sockets.calls).toEqual([
      [
        { hostname: "160.79.104.10", port: 443 },
        { secureTransport: "starttls", allowHalfOpen: false },
      ],
    ]);
    expect(sockets.tls).toEqual([{ expectedServerHostname: "claude.ai" }]);
  });
});
