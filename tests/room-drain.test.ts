import { describe, expect, it } from "vitest";
import { RoomState } from "./helpers/room";

/** The test room waits for its background work (tests/helpers/room.ts). */

describe("the drain of the test room", (): void => {
  it("also waits for work that background work starts while the room waits", async (): Promise<void> => {
    const room = new RoomState({ toString: (): string => "room" });
    const done: string[] = [];
    room.waitUntil(
      Promise.resolve().then((): void => {
        // A timer run queues its post after its own awaits, as the chatbot does.
        room.waitUntil(
          new Promise<void>((resolve): void => {
            setTimeout((): void => {
              done.push("post");
              resolve();
            }, 20);
          }),
        );
      }),
    );
    await room.drain();
    expect(done).toEqual(["post"]);
  });
});
