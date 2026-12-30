import { describe, expect, test } from "bun:test";
import {
  MIN_CHOICES,
  predict,
  train,
  type Example,
  type Post,
} from "../../src/pkms/web_ext_bookmarks/lib/model.js";
import type { RouteId } from "../../src/pkms/web_ext_bookmarks/lib/routes.js";

let next = 10_000;

function post(text: string, extra: Partial<Post> = {}): Post {
  next += 1;

  return {
    id: String(next),
    handle: "someone",
    name: "Someone",
    text,
    quote: "",
    links: [],
    sites: [],
    media: [],
    media_type: "",
    created_at: null,
    ...extra,
  };
}

const TOPICS: { route: RouteId; handle: string; words: string[] }[] = [
  { route: "reference", handle: "db_notes", words: ["sqlite", "index", "query", "vacuum", "wal"] },
  { route: "fun", handle: "catposter", words: ["cat", "zoomies", "chaos", "gremlin", "nap"] },
  { route: "act", handle: "grants", words: ["grant", "stipend", "cohort", "open", "seats"] },
  { route: "read", handle: "longform", words: ["history", "empire", "archive", "letters", "war"] },
];

function sample(count: number, offset: number): Example[] {
  return Array.from({ length: count }, (_, i) => {
    const topic = TOPICS[i % TOPICS.length]!;
    const pick = (step: number) => topic.words[(i * step + offset) % topic.words.length]!;

    return {
      post: post(`${pick(1)} ${pick(2)} about ${pick(3)} number ${i}`, { handle: topic.handle }),
      route: topic.route,
    };
  });
}

describe("bookmark model", () => {
  test("before enough choices it guesses but is never sure", () => {
    const model = train(sample(MIN_CHOICES - 1, 0));
    const guess = predict(model, post("sqlite index query", { handle: "db_notes" }));

    expect(guess.route).toBe("reference");
    expect(guess.sure).toBe(false);
  });

  test("a new install already leans on what the post looks like", () => {
    const model = train([]);

    expect(predict(model, post("new release", { sites: ["github.com"] })).route).toBe("reference");
    expect(predict(model, post("lol this meme")).route).toBe("fun");
    expect(predict(model, post("Apply before the deadline")).route).toBe("act");
  });

  test("it sorts unseen posts the way the person sorted similar ones", () => {
    const model = train(sample(40, 0));
    const held = sample(20, 1);
    const right = held.filter((example) => predict(model, example.post).route === example.route);

    expect(right.length).toBe(held.length);
  });

  test("the person's choices outrank the built-in leanings", () => {
    const choices = Array.from({ length: 14 }, (_, i) => ({
      post: post(`release ${i}`, { handle: `dev${i}`, sites: ["github.com"] }),
      route: "life-os" as const,
    }));

    const guess = predict(train(choices), post("fresh release", { sites: ["github.com"] }));

    expect(guess.route).toBe("life-os");
    expect(guess.sure).toBe(true);
    expect(guess.why).toBe("14 of 14 github.com links");
  });

  test("a post unlike anything seen is left to the person even when one route dominates", () => {
    const choices = Array.from({ length: 30 }, (_, i) => ({
      post: post(`history letters ${i}`, { handle: "longform" }),
      route: "read" as const,
    }));

    const guess = predict(train(choices), post("quantum tariffs", { handle: "stranger" }));

    expect(guess.sure).toBe(false);
  });

  test("Japanese posts are split into words it can learn from", () => {
    const choices = Array.from({ length: 14 }, (_, i) => ({
      post: post(i % 2 ? "ヲタ芸の技を練習する動画" : "東京の天気は晴れです", {
        handle: `jp${i}`,
      }),
      route: i % 2 ? ("reference" as const) : ("let-go" as const),
    }));

    expect(predict(train(choices), post("新しいヲタ芸の技")).route).toBe("reference");
  });

  test("training on the largest history stays quick enough to run on a click", () => {
    const started = performance.now();

    train(sample(1500, 0));
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
