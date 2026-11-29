/**
 * Stands in for `cloudflare:sockets` outside workerd: vitest.config.ts aliases the module to this file. Tests give the
 * metadata transport a fake network instead (tests/client-metadata-fetch.test.ts).
 */
export function connect(): never {
  throw new Error("TCP sockets exist only in workerd.");
}
