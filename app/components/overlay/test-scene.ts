import { CHAT_TEST_MS } from "../../lib/chat-test";
import type { ContentLayer, ContentSource } from "../../lib/overlay-layers";
import type { OverlayPoll, OverlayScene } from "./overlay-stage";

/** The id of the sample poll, topic and card of a test. No entry of a page has it. */
const TEST_REF = "test";

const POLL_OPTIONS: readonly string[] = ["The dust storm", "The scrap yard", "The radio tower"];
/** The votes of each option at the end of a test. */
const POLL_VOTES: readonly number[] = [46, 31, 19];

/** The sample poll `elapsed` milliseconds into a test: the votes come in until the test ends. */
function testPoll(elapsed: number): OverlayPoll {
  const part: number = Math.min(1, Math.max(0, elapsed) / CHAT_TEST_MS);
  const counts: number[] = POLL_VOTES.map((votes: number): number => Math.round(votes * part));
  return {
    id: TEST_REF,
    title: "Where do we go next?",
    kind: "choice",
    options: [...POLL_OPTIONS],
    endsAt: null,
    revealed: false,
    counts,
    total: counts.reduce((sum: number, count: number): number => sum + count, 0),
    mash: null,
    byOwner: true,
  };
}

/** The source of a content layer during a test: the sample of that layer. */
export function testSource(layer: ContentLayer): ContentSource {
  return { type: layer, ref: layer === "poll" || layer === "topic" || layer === "card" ? TEST_REF : null };
}

/**
 * The scene of a test, `elapsed` milliseconds into it: sample data for each content layer, in place of the data of
 * the page. The poll shows its result, and its votes come in. The texts are samples of the look, as the sample chat
 * is: no person wrote them, and they have no translation.
 */
export function testScene(scene: OverlayScene, elapsed: number): OverlayScene {
  return {
    ...scene,
    overlay: {
      showResults: true,
      message: "Sample message: welcome to the stream!",
      messageStyle: "info",
      messageUntil: 0,
    },
    polls: [testPoll(elapsed)],
    data: {
      polls: [],
      topics: [
        {
          id: TEST_REF,
          title: "Which boss do we fight first?",
          category: "",
          author: "Zoë_Ünter",
          avatar: null,
          avatarPreset: 3,
          likes: 12 + Math.floor(Math.max(0, elapsed) / 5_000),
        },
      ],
      cards: [
        {
          id: TEST_REF,
          icon: null,
          title: "Join the community",
          body: "Chat between streams and vote for the next topic.",
          label: null,
          target: null,
        },
      ],
      next: { title: "Sample stream: wasteland radio", startsAt: scene.now + 45 * 60_000 },
      support: null,
      topicComment: null,
    },
  };
}
