import { describe, expect, it } from "vitest";
import { isNetworkError, isUnavailableResponse } from "../app/components/use-load-retry";

describe("a data request that did not reach the server", (): void => {
  it("knows the failed-fetch messages of each browser, also when React Router wraps the error", (): void => {
    for (const message of [
      "Failed to fetch",
      "NetworkError when attempting to fetch resource.",
      "Load failed",
      "network error",
      "Error in input stream",
    ]) {
      expect(isNetworkError(new TypeError(message)), message).toBe(true);
      const decode = new Error("Unable to decode turbo-stream response", { cause: new TypeError(message) });
      expect(isNetworkError(decode), message).toBe(true);
    }
  });

  it("leaves server answers, code errors and decode errors of another cause to the error page", (): void => {
    expect(isNetworkError(new Error("Failed to fetch"))).toBe(false);
    expect(isNetworkError(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isNetworkError(new Error("Unable to decode turbo-stream response", { cause: new SyntaxError("x") }))).toBe(
      false,
    );
    expect(isNetworkError("Failed to fetch")).toBe(false);
    expect(isNetworkError({ status: 503, statusText: "Service Unavailable" })).toBe(false);
  });
});

describe("a data request that the server could not answer for a moment", (): void => {
  function answer(status: number): { status: number; statusText: string; internal: boolean; data: string } {
    return { status, statusText: "", internal: false, data: "" };
  }

  it("knows the answers of a deploy or a short failure", (): void => {
    for (const status of [502, 503, 504]) expect(isUnavailableResponse(answer(status)), String(status)).toBe(true);
  });

  it("leaves other answers and errors that are not answers to the error page", (): void => {
    for (const status of [403, 404, 429, 500, 501]) {
      expect(isUnavailableResponse(answer(status)), String(status)).toBe(false);
    }
    expect(isUnavailableResponse(new TypeError("Failed to fetch"))).toBe(false);
    expect(isUnavailableResponse({ status: 503 })).toBe(false);
    expect(isUnavailableResponse(null)).toBe(false);
  });
});
