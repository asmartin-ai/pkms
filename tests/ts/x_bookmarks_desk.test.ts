import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { makeServer } from "../../src/pkms/capture_service.ts";
import {
  openDesk,
  SETTLE_MS,
  type Desk,
  type DeskRecord,
  type DeskStorage,
} from "../../src/pkms/web_ext_bookmarks/lib/desk.js";
import type { Post } from "../../src/pkms/web_ext_bookmarks/lib/model.js";
import { syncBookmarks } from "../../src/pkms/x_bookmarks.ts";
import { mkTmp, rmTmp } from "./helpers.ts";

const TOKEN = "test-token";

function memory(): DeskStorage<DeskRecord> {
  const kept = new Map<string, DeskRecord>();

  return {
    get: async () => structuredClone(Object.fromEntries(kept)),
    set: async (update) => {
      for (const [key, value] of Object.entries(update)) kept.set(key, structuredClone(value));
    },
    remove: async (keys) => {
      for (const key of keys) kept.delete(key);
    },
  };
}

function post(id: number, text = "a post", extra: Partial<Post> = {}): Post {
  return {
    id: String(10_000 + id),
    handle: "db_notes",
    name: "Database Notes",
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

let root: string;

let server: ReturnType<typeof makeServer>;

let base: string;

let clock: number;

const now = () => new Date(clock);

function desk(
  storage = memory(),
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  return openDesk({ storage, fetch: fetcher, now });
}

async function connected(storage = memory()): Promise<Desk> {
  const open = await desk(storage);

  await open.configure({ baseUrl: base, token: TOKEN });

  return open;
}

beforeEach(() => {
  root = mkTmp();
  clock = Date.parse("2026-12-22T12:00:00.000Z");
  mkdirSync(join(root, "vault"), { recursive: true });
  server = makeServer({
    vault: join(root, "vault"),
    indexDir: join(root, ".index"),
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  await server.stop(true);
  rmTmp(root);
});

describe("offline folder", () => {
  test("choices survive a restart without any network", async () => {
    const storage = memory();
    const first = await desk(storage);

    await first.choose(post(1), "reference");
    await first.note("10001", "for the index rewrite");
    const second = await desk(storage);
    const [record] = second.overview().records;

    expect(record?.route).toBe("reference");
    expect(record?.note).toBe("for the index rewrite");
    expect(second.overview().waiting).toBe(1);
  });

  test("a failed sync keeps everything waiting", async () => {
    const open = await desk(memory(), () => Promise.reject(new Error("refused")));

    await open.configure({ token: TOKEN });
    await open.choose(post(1), "act");
    expect(open.sync()).rejects.toThrow("safe in the offline folder");
    expect(open.overview().waiting).toBe(1);
  });

  test("syncing empties the folder and a second sync sends nothing", async () => {
    const open = await connected();

    await open.choose(post(1), "act");
    await open.choose(post(2), "fun");
    expect(await open.sync()).toEqual({ sent: 2, refused: 0 });
    expect(open.overview().waiting).toBe(0);
    expect(await open.sync()).toEqual({ sent: 0, refused: 0 });
  });

  test("the background sync leaves fresh choices alone so they can still be undone", async () => {
    const open = await connected();

    await open.choose(post(1), "act");
    expect((await open.sync({ settledOnly: true })).sent).toBe(0);
    expect(await open.undo(["10001"])).toBe(1);
    await open.choose(post(2), "act");
    clock += SETTLE_MS;
    expect((await open.sync({ settledOnly: true })).sent).toBe(1);
  });

  test("a synced post can be changed but not silently dropped", async () => {
    const open = await connected();

    await open.choose(post(1), "act");
    await open.sync();
    await open.choose(post(1), "fun");
    expect(await open.undo(["10001"])).toBe(0);
    expect((await open.sync()).sent).toBe(1);
  });

  test("another device picks up earlier choices and learns from them", async () => {
    const desktop = await connected();

    for (let i = 0; i < 14; i++) await desktop.choose(post(i, `sqlite tip ${i}`), "reference");
    await desktop.sync();
    const phone = await connected();

    await phone.sync();
    expect(phone.overview().choices).toBe(14);
    expect(phone.look([post(3)])[0]?.record?.route).toBe("reference");
    expect(phone.look([post(99, "sqlite trick")])[0]?.guess?.sure).toBe(true);
  });

  test("the later decision wins when two devices disagree", async () => {
    const desktop = await connected();
    const phone = await connected();

    await desktop.choose(post(1), "act");
    clock += 60_000;
    await phone.choose(post(1), "fun");
    await phone.sync();
    await desktop.sync();
    expect(desktop.look([post(1)])[0]?.record?.route).toBe("fun");
    expect(desktop.overview().waiting).toBe(0);
  });

  test("a post khaos refuses stays in the folder with the reason", async () => {
    const open = await connected();

    await open.choose(post(1, "fine"), "act");
    await open.choose(post(2, "bad", { handle: "not a handle" }), "act");
    expect(await open.sync()).toEqual({ sent: 1, refused: 1 });
    const stuck = open.overview().records.find((record) => !record.synced);

    expect(stuck?.post.id).toBe("10002");
    expect(stuck?.problem).toContain("handle");
  });

  test("the folder file holds what is waiting", async () => {
    const open = await desk();

    await open.choose(post(1), "read");
    const { ids, body } = open.folderFile();

    expect(ids).toEqual(["10001"]);
    const reply = syncBookmarks(root, join(root, "vault"), { since: 0, ...JSON.parse(body) });

    expect(reply.results).toEqual([{ id: "10001", state: "stored" }]);
    await open.markFiled(ids);
    expect(open.overview().records[0]?.filed).toBe(true);
  });
});

describe("sort for me", () => {
  test("it asks for more choices before sorting anything", async () => {
    const open = await desk();

    await open.choose(post(1, "sqlite tip"), "reference");
    const result = await open.auto([post(2, "sqlite trick")]);

    expect(result.applied).toEqual([]);
    expect(result.learning).toBe(11);
  });

  test("it applies sure guesses, leaves the rest, and does not learn from itself", async () => {
    const open = await desk();

    for (let i = 0; i < 14; i++) await open.choose(post(i, `sqlite tip ${i}`), "reference");
    const stranger = post(51, "quantum tariffs", { handle: "stranger" });
    const result = await open.auto([post(50, "sqlite trick"), stranger]);

    expect(result.applied).toEqual(["10050"]);
    expect(result.unsure).toEqual(["10051"]);
    expect(open.overview().choices).toBe(14);
    expect(open.look([post(50)])[0]?.record?.by).toBe("model");
  });

  test("it never overwrites a choice the person made", async () => {
    const open = await desk();

    for (let i = 0; i < 14; i++) await open.choose(post(i, `sqlite tip ${i}`), "reference");
    await open.choose(post(50, "sqlite joke"), "fun");
    expect((await open.auto([post(50, "sqlite joke")])).applied).toEqual([]);
    expect(open.look([post(50)])[0]?.record?.route).toBe("fun");
  });

  test("the LLM is only asked when switched on, and only about unsure posts", async () => {
    const asked: string[] = [];

    const open = await desk(memory(), async (_url, init) => {
      const body = JSON.parse(String(init.body));

      asked.push(...body.posts.map((item: Post) => item.id));

      return Response.json({
        version: 1,
        decisions: [
          { id: "10060", route: "read", reason: "a long essay", confidence: 0.9 },
          { id: "10061", route: "fun", reason: "maybe a joke", confidence: 0.4 },
        ],
      });
    });

    await open.configure({ token: TOKEN });

    for (let i = 0; i < 14; i++) await open.choose(post(i, `sqlite tip ${i}`), "reference");
    const strangers = [60, 61].map((id) => post(id, "quantum tariffs", { handle: "stranger" }));

    await open.auto(strangers);
    expect(asked).toEqual([]);
    await open.configure({ llm: true });
    const result = await open.auto([post(50, "sqlite trick"), ...strangers]);

    expect(asked).toEqual(["10060", "10061"]);
    expect(result.applied.sort()).toEqual(["10050", "10060"]);
    expect(result.hints.map((hint) => hint.guess?.route)).toEqual(["fun"]);
    expect(open.look(strangers)[0]?.record?.by).toBe("llm");
  });

  test("an unreachable LLM still leaves the local results in place", async () => {
    const open = await desk(memory(), () => Promise.reject(new Error("refused")));

    await open.configure({ token: TOKEN, llm: true });

    for (let i = 0; i < 14; i++) await open.choose(post(i, `sqlite tip ${i}`), "reference");
    const stranger = post(51, "quantum tariffs", { handle: "stranger" });
    const result = await open.auto([post(50, "sqlite trick"), stranger]);

    expect(result.applied).toEqual(["10050"]);
    expect(result.trouble).toContain("Couldn't reach khaos");
  });

  test("overruling an automatic sort counts against its record", async () => {
    const open = await desk();

    for (let i = 0; i < 14; i++) await open.choose(post(i, `sqlite tip ${i}`), "reference");
    const before = open.overview();

    await open.auto([post(50, "sqlite trick")]);
    await open.choose(post(50, "sqlite trick"), "fun");
    const after = open.overview();

    expect(after.judged).toBe(before.judged + 1);
    expect(after.agreed).toBe(before.agreed);
    expect(after.choices).toBe(15);
  });
});
