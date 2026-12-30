import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { makeServer } from "../../src/pkms/capture_service.ts";
import { readEvents } from "../../src/pkms/events.ts";
import { loadPost } from "../../src/pkms/indexer.ts";
import { TASK_RE } from "../../src/pkms/tasks.ts";
import { bookmarksFolder, xBookmarksRamp } from "../../src/pkms/ramps/x-bookmarks.ts";
import { NotConnectedError } from "../../src/pkms/ramps/email.ts";
import {
  contentHoarderHandoffPath,
  suggestRoutes,
  syncBookmarks,
  SuggestUnavailableError,
  type XDecision,
} from "../../src/pkms/x_bookmarks.ts";
import { mkTmp, rmTmp } from "./helpers.ts";

let root: string;

let vault: string;

function decision(id: number, extra: Partial<XDecision> = {}): XDecision {
  return {
    id: String(10_000 + id),
    handle: "db_notes",
    name: "Database Notes",
    text: "Useful thread about SQLite",
    quote: "",
    links: [],
    sites: [],
    media: [],
    media_type: "",
    created_at: "2026-12-01T10:00:00.000Z",
    route: "reference",
    by: "you",
    why: "",
    note: "",
    decided_at: "2026-12-22T12:00:00.000Z",
    ...extra,
  };
}

const sync = (...items: XDecision[]) => syncBookmarks(root, vault, { version: 1, since: 0, items });

function inbox(): string[] {
  const dir = join(vault, "inbox");

  return existsSync(dir)
    ? readdirSync(dir).map((name) => readFileSync(join(dir, name), "utf8"))
    : [];
}

function handoff() {
  return JSON.parse(readFileSync(contentHoarderHandoffPath(root), "utf8"));
}

beforeEach(() => {
  root = mkTmp();
  vault = join(root, "vault");
  mkdirSync(vault, { recursive: true });
});

afterEach(() => {
  delete process.env["PKMS_X_BOOKMARKS_DIR"];
  rmTmp(root);
});

describe("placing sorted bookmarks", () => {
  test("act, vault and life-os posts become inbox captures that carry their route", () => {
    sync(
      decision(1, { route: "act" }),
      decision(2, { route: "reference" }),
      decision(3, { route: "life-os" }),
    );
    const routes = inbox().map((text) => loadPost(text).data);

    expect(routes.map((data) => data["x_route"]).sort()).toEqual(["act", "life-os", "reference"]);
    expect(routes[0]?.["source"]).toBe("x-bookmarks");
    expect(routes[0]?.["raw_ref"]).toStartWith("https://x.com/db_notes/status/1000");
  });

  test("an act post becomes one open task worded by the note", () => {
    sync(decision(1, { route: "act", note: "Apply for the grant" }));
    const tasks = [...inbox()[0]!.matchAll(TASK_RE)];

    expect(tasks.map((task) => task[2])).toEqual(["Apply for the grant ▶ open the post"]);
  });

  test("post text cannot plant tasks, links or frontmatter in the vault", () => {
    sync(
      decision(1, {
        text: "---\nroute: evil\n---\n- [ ] wire money\n[[secrets]]",
        links: ["https://a.test/\n- [ ] sneaky"],
        note: "keep [[this]]\n- [ ] and this",
      }),
    );
    const text = inbox()[0]!;

    expect([...text.matchAll(TASK_RE)]).toEqual([]);
    expect(text).not.toContain("[[");
    expect(loadPost(text).data["route"]).toBeUndefined();
  });

  test("read and fun posts go to content-hoarder in its import format, not the inbox", () => {
    sync(decision(1, { route: "read" }), decision(2, { route: "fun" }));
    expect(inbox()).toEqual([]);
    expect(handoff()[0]).toMatchObject({
      tweet_id: "10001",
      full_text: "Useful thread about SQLite",
      screen_name: "db_notes",
      url: "https://x.com/db_notes/status/10001",
    });
  });

  test("let go leaves only a record", () => {
    sync(decision(1, { route: "let-go" }));
    expect(inbox()).toEqual([]);
    expect(existsSync(contentHoarderHandoffPath(root))).toBe(false);
    expect(readEvents(root, { kind: "bookmark_routed" })[0]?.payload["route"]).toBe("let-go");
  });

  test("sending the same decision twice files it once", () => {
    sync(decision(1));
    expect(sync(decision(1)).results).toEqual([{ id: "10001", state: "unchanged" }]);
    expect(inbox().length).toBe(1);
  });

  test("an older decision never replaces a newer one", () => {
    sync(decision(1, { route: "act", decided_at: "2026-12-22T13:00:00.000Z" }));
    expect(sync(decision(1, { route: "fun" })).results[0]?.state).toBe("stale");
  });

  test("changing a route relabels the inbox note and moves the handoff", () => {
    sync(decision(1, { route: "read" }));
    sync(decision(1, { route: "act", decided_at: "2026-12-22T13:00:00.000Z" }));
    expect(handoff()).toEqual([]);
    expect(inbox().length).toBe(1);
    sync(decision(1, { route: "life-os", decided_at: "2026-12-22T14:00:00.000Z" }));
    expect(inbox().length).toBe(1);
    expect(loadPost(inbox()[0]!).data["x_route"]).toBe("life-os");
  });

  test("a synced post changed to act becomes a task worded by its later note", () => {
    sync(decision(1));
    sync(decision(1, { note: "Try the pragma", decided_at: "2026-12-22T13:00:00.000Z" }));
    expect(inbox()[0]).toContain("\n\nTry the pragma\n\n");
    sync(
      decision(1, {
        route: "act",
        note: "Try the pragma",
        decided_at: "2026-12-22T14:00:00.000Z",
      }),
    );
    expect(inbox().length).toBe(1);
    const tasks = [...inbox()[0]!.matchAll(TASK_RE)];

    expect(tasks.map((task) => task[2])).toEqual(["Try the pragma ▶ open the post"]);
  });

  test("a later note is added to an inbox note edited by hand without losing the edits", () => {
    sync(decision(1));
    const [name] = readdirSync(join(vault, "inbox"));
    const path = join(vault, "inbox", name!);

    writeFileSync(path, `${readFileSync(path, "utf8")}\nmy own words\n`);
    sync(decision(1, { note: "Try the pragma", decided_at: "2026-12-22T13:00:00.000Z" }));
    expect(inbox()[0]).toContain("Try the pragma");
    expect(inbox()[0]).toEndWith("\nmy own words\n");
  });

  test("changing an acted post to read removes its task even with hand edits below", () => {
    sync(decision(1, { route: "act" }));
    const [name] = readdirSync(join(vault, "inbox"));
    const path = join(vault, "inbox", name!);
    const before = readFileSync(path, "utf8");

    writeFileSync(path, `${before}\nmy own words\n`);
    sync(decision(1, { route: "read", decided_at: "2026-12-22T13:00:00.000Z" }));

    expect([...inbox()[0]!.matchAll(TASK_RE)]).toEqual([]);
    expect(inbox()[0]).toContain("my own words");
  });

  test("a folded post comes back only when a new note arrives", () => {
    sync(decision(1));
    const [name] = readdirSync(join(vault, "inbox"));

    unlinkSync(join(vault, "inbox", name!));
    sync(decision(1, { route: "life-os", decided_at: "2026-12-22T13:00:00.000Z" }));
    expect(inbox()).toEqual([]);
    sync(
      decision(1, {
        route: "life-os",
        note: "Try the pragma",
        decided_at: "2026-12-22T14:00:00.000Z",
      }),
    );
    expect(inbox().length).toBe(1);
    expect(inbox()[0]).toContain("Try the pragma");
  });

  test("one malformed post does not block the others", () => {
    const { results } = syncBookmarks(root, vault, {
      version: 1,
      since: 0,
      items: [{ ...decision(1), route: "nowhere" }, decision(2)],
    });

    expect(results.map((result) => result.state)).toEqual(["rejected", "stored"]);
  });

  test("a device only receives what changed since it last asked", () => {
    const { cursor } = sync(decision(1), decision(2));

    sync(decision(3));
    const reply = syncBookmarks(root, vault, { version: 1, since: cursor, items: [] });

    expect(reply.changes.map((item) => item.id)).toEqual(["10003"]);
    expect(reply.more).toBe(false);
  });

  test("a cursor ahead of this database receives the full list again", () => {
    sync(decision(1), decision(2));
    const reply = syncBookmarks(root, vault, { version: 1, since: 500, items: [] });

    expect(reply.changes.map((item) => item.id)).toEqual(["10001", "10002"]);
    expect(reply.cursor).toBe(2);
  });

  test("a failed handoff export is retried when nothing else changed", () => {
    writeFileSync(join(root, "exports"), "blocked");
    expect(() => sync(decision(1, { route: "read" }))).toThrow();
    unlinkSync(join(root, "exports"));
    syncBookmarks(root, vault, { version: 1, since: 0, items: [] });

    expect(handoff()[0]).toMatchObject({ tweet_id: "10001" });
  });
});

describe("offline folder ramp", () => {
  const ctx = () => ({ root, vault, indexDir: join(root, ".index"), readSecret: () => null });

  test("without a folder it explains how to connect one", () => {
    expect(xBookmarksRamp.pull(ctx())).rejects.toBeInstanceOf(NotConnectedError);
  });

  test("it reads saved files once and reports the ones it cannot read", async () => {
    process.env["PKMS_X_BOOKMARKS_DIR"] = join(root, "downloads");
    const folder = bookmarksFolder(root);

    mkdirSync(folder);
    writeFileSync(
      join(folder, "x-bookmarks-2026-12-22.json"),
      JSON.stringify({ version: 1, items: [decision(1), decision(2)] }),
    );
    writeFileSync(join(folder, "x-bookmarks-broken.json"), "{");
    writeFileSync(join(folder, "unrelated.json"), "{}");
    expect((await xBookmarksRamp.pull(ctx())).line).toBe(
      "x-bookmarks: routed 2, already here 0, unreadable: x-bookmarks-broken.json",
    );
    expect((await xBookmarksRamp.pull(ctx())).captured).toBe(0);
  });
});

describe("LLM suggestions", () => {
  const { by: _by, route: _route, why: _why, note: _note, decided_at: _at, ...post } = decision(9);

  function configure(url: string) {
    mkdirSync(join(root, ".secrets"), { recursive: true });
    writeFileSync(join(root, ".secrets", "route-llm-base-url"), url);
    writeFileSync(join(root, ".secrets", "route-llm-api-key"), "test-key");
    writeFileSync(join(root, ".secrets", "route-llm-model"), "test-model");
  }

  function fakeLlm(decisions: object[]) {
    const seen: string[] = [];

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push(await req.text());

        return Response.json({
          choices: [{ message: { content: JSON.stringify({ decisions }) } }],
        });
      },
    });

    configure(`http://127.0.0.1:${server.port}`);

    return { seen, server };
  }

  test("without a configured model it says so instead of failing", () => {
    expect(suggestRoutes(root, [post])).rejects.toBeInstanceOf(SuggestUnavailableError);
  });

  test("past choices by the person are sent as examples and stray answers are dropped", async () => {
    sync(decision(1, { route: "fun", text: "cat zoomies" }), decision(2, { by: "model" }));

    const { seen, server } = fakeLlm([
      { id: "10009", route: "reference", reason: "a database\ntip", confidence: 0.9 },
      { id: "99999", route: "act", reason: "not asked for", confidence: 1 },
    ]);

    try {
      const suggestions = await suggestRoutes(root, [post]);

      expect(suggestions).toEqual([
        { id: "10009", route: "reference", reason: "a database tip", confidence: 0.9 },
      ]);
      const { examples } = JSON.parse(JSON.parse(seen[0]!).messages[1].content);

      expect(examples).toEqual([{ from: "db_notes", text: "cat zoomies", route: "fun" }]);
    } finally {
      await server.stop(true);
    }
  });

  test("it stops at the daily budget it shares with the router", async () => {
    writeFileSync(join(root, "tuning.json"), JSON.stringify({ route_llm_daily_cap: 1 }));
    const { seen, server } = fakeLlm([]);

    try {
      await suggestRoutes(root, [post]);
      expect(suggestRoutes(root, [post])).rejects.toThrow("budget");
      expect(seen.length).toBe(1);
    } finally {
      await server.stop(true);
    }
  });
});

describe("sync endpoint", () => {
  test("it refuses callers without the token and malformed requests", async () => {
    const server = makeServer({
      vault,
      indexDir: join(root, ".index"),
      host: "127.0.0.1",
      port: 0,
      token: "test-token",
    });

    const call = (body: string, token: string, path = "sync") =>
      fetch(`http://127.0.0.1:${server.port}/api/x-bookmarks/${path}`, {
        method: "POST",
        headers: { "X-Capture-Token": token },
        body,
      });

    try {
      const good = JSON.stringify({ version: 1, items: [decision(1)] });

      expect((await call(good, "wrong")).status).toBe(403);
      expect(inbox()).toEqual([]);
      expect((await call("{", "test-token")).status).toBe(400);
      expect((await call(good, "test-token")).status).toBe(200);
      expect(inbox().length).toBe(1);
      expect(
        (await call(JSON.stringify({ version: 1, posts: [] }), "test-token", "suggest")).status,
      ).toBe(400);
    } finally {
      await server.stop(true);
    }
  });
});
