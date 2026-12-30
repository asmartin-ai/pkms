import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

const SCRIPT = readFileSync(
  join(import.meta.dir, "../../src/pkms/web_ext_bookmarks/content/extract.js"),
  "utf8",
);

interface Fiber {
  memoizedProps: string | { value: object };
  return: Fiber | null;
}

function readLongPost(memory: { __reactFiber$x?: Fiber }) {
  const words = { nodeType: 3, data: "The start of it", closest: () => null };
  const text = { ...memory, childNodes: [words], closest: () => null };
  const link = { closest: () => null, getAttribute: () => "/db/status/1800000000000001" };

  const stamp = {
    dateTime: "2026-12-22T10:00:00.000Z",
    closest: (selector: string) => (selector === "a" ? link : null),
  };

  const found = new Map<string, object[]>([
    ['a[href*="/status/"] time', [stamp]],
    ['[data-testid="tweetText"]', [text]],
    ['[data-testid="tweet-text-show-more-link"]', [link]],
  ]);

  const article = {
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: (selector: string) => found.get(selector) ?? [],
  };

  return runInNewContext(`${SCRIPT}; khaosExtract.readPost(article)`, {
    article,
    Node: { TEXT_NODE: 3 },
    URL,
  });
}

test("a long post is read whole, with its short links opened up", () => {
  const value = {
    is_expandable: true,
    text: "The start of it and the rest https://t.co/abc",
    entity_set: {
      urls: [{ url: "https://t.co/abc", expanded_url: "https://www.sqlite.org/wal.html" }],
    },
  };

  const post = readLongPost({
    __reactFiber$x: { memoizedProps: "text", return: { memoizedProps: { value }, return: null } },
  });

  expect(post.text).toBe("The start of it and the rest https://www.sqlite.org/wal.html");
  expect([...post.links]).toEqual(["https://www.sqlite.org/wal.html"]);
  expect([...post.sites]).toEqual(["sqlite.org"]);
});

test("a long post X keeps no full text for is marked as cut", () => {
  expect(readLongPost({}).text).toBe("The start of it…");
});

test.each([
  ["/i/bookmarks", true],
  ["/i/bookmarks/1800000000000000001", true],
  ["/i/history", true],
  ["/i/history/", true],
  ["/i/history/likes", false],
  ["/i/bookmarksfoo", false],
  ["/home", false],
])("panels at %s: %p", (pathname, shown) => {
  expect(runInNewContext(`${SCRIPT}; khaosExtract.onBookmarks()`, { location: { pathname } })).toBe(
    shown,
  );
});
