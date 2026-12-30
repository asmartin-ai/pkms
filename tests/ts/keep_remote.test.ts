import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { connectKeep, syncKeep } from "../../src/pkms/keep_remote.ts";
import { Keep } from "../../src/pkms/keep_transport.ts";
import { mkTmp, rmTmp } from "./helpers.ts";

const STAMPS = { created: "2026-01-01T00:00:00.000000Z", updated: "2026-01-02T00:00:00.000000Z" };

const NEVER = "1970-01-01T00:00:00.000000Z";

const LONG_AGO = "2026-02-01T00:00:00.000000Z";

function top(id: string, over: Partial<{ isArchived: boolean; isPinned: boolean }> = {}) {
  return {
    type: "NOTE",
    id,
    serverId: `s-${id}`,
    parentId: "root",
    title: id,
    baseVersion: 1,
    timestamps: { ...STAMPS, trashed: NEVER },
    ...over,
  };
}

const Upload = z.object({
  nodes: z.array(
    z.looseObject({
      id: z.string(),
      isArchived: z.boolean().optional(),
      isPinned: z.boolean().optional(),
      checked: z.boolean().optional(),
      timestamps: z.looseObject({ trashed: z.string().optional() }),
    }),
  ),
});

function google(uploads: Array<z.infer<typeof Upload>["nodes"]>) {
  let pulls = 0;

  return Bun.serve({
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/auth") {
        const form = new URLSearchParams(await request.text());

        if (form.get("Token") === "used-up")
          return new Response("Error=BadAuthentication\n", { status: 403 });

        return new Response(
          form.has("Token") ? "Token=aas_et/new\n" : `Auth=for-${form.get("EncryptedPasswd")}\n`,
        );
      }

      const { nodes } = Upload.parse(await request.json());
      uploads.push(nodes);
      pulls += 1;

      return Response.json({
        nodes:
          pulls === 1
            ? [
                { ...top("plain"), labelIds: [{ labelId: "L1" }] },
                top("pinned", { isPinned: true }),
                { ...top("binned"), timestamps: { ...STAMPS, trashed: LONG_AGO } },
                top("photo"),
                {
                  type: "BLOB",
                  id: "img",
                  serverId: "s-img",
                  parentId: "photo",
                  blob: { type: "IMAGE" },
                  timestamps: STAMPS,
                },
              ]
            : [],
        userInfo: { labels: [{ mainId: "L1", name: "recipes" }] },
        toVersion: `v${pulls}`,
      });
    },
  });
}

test("moves notes both ways, and never trashes an edited note or one with a picture", async () => {
  const uploads: Array<z.infer<typeof Upload>["nodes"]> = [];
  const server = google(uploads);

  try {
    const keep = new Keep("a@example.test", "t", "d", {
      authUrl: `${server.url.origin}/auth`,
      apiUrl: `${server.url.origin}/`,
    });

    await keep.authenticate();
    const first = await syncKeep(keep, []);
    const digest = new Map(first.notes.map((note) => [note.id, note.digest]));

    expect(uploads).toHaveLength(1);
    expect(first.notes.map((note) => [note.id, note.place, note.attachments])).toEqual([
      ["plain", "active", 0],
      ["pinned", "active", 0],
      ["binned", "trashed", 0],
      ["photo", "active", 1],
    ]);
    expect(first.notes[0]?.labels).toEqual(["recipes"]);

    const second = await syncKeep(keep, [
      { id: "plain", to: "trashed", digest: digest.get("plain") ?? "" },
      { id: "pinned", to: "archived", digest: "stale" },
      { id: "binned", to: "active", digest: "stale" },
      { id: "photo", to: "trashed", digest: digest.get("photo") ?? "" },
      { id: "gone", to: "archived", digest: "" },
    ]);

    expect(second.applied).toEqual(["plain", "pinned", "binned"]);
    expect(second.refused).toEqual([
      { id: "photo", reason: "attachments" },
      { id: "gone", reason: "missing" },
    ]);

    const sent = new Map(uploads[1]?.map((node) => [node.id, node]));

    expect([...sent.keys()].toSorted()).toEqual(["binned", "pinned", "plain"]);
    expect(Date.parse(sent.get("plain")?.timestamps.trashed ?? "")).toBeGreaterThan(0);
    expect(sent.get("pinned")).toMatchObject({ isArchived: true, isPinned: false });
    expect(sent.get("binned")?.timestamps.trashed).toBe(NEVER);

    const edited = await syncKeep(keep, [{ id: "binned", to: "trashed", digest: "stale" }]);

    expect(edited.refused).toEqual([{ id: "binned", reason: "edited" }]);
    expect(uploads).toHaveLength(2);
  } finally {
    server.stop(true);
  }
});

test("ticks a checklist item and leaves its neighbours alone", async () => {
  const item = (id: string, sortValue: number, checked: boolean) => ({
    type: "LIST_ITEM",
    id,
    serverId: `s-${id}`,
    parentId: "list",
    sortValue,
    text: id,
    checked,
    timestamps: STAMPS,
  });

  const keep = new Keep("a@example.test", "t", "d");
  const uploads: string[][] = [];

  keep.restore({
    keep_version: "v1",
    labels: [],
    nodes: [
      { ...top("list"), type: "LIST" },
      item("gloves", 3, false),
      item("rent", 2, true),
      { ...item("late fee", 1, false), superListItemId: "rent" },
      top("plain"),
    ],
  });

  const sync = {
    all: () => keep.all(),
    labelNames: () => keep.labelNames(),
    sync: async () => {
      uploads.push(
        keep
          .all()
          .flatMap((note) => note.childNodes)
          .flatMap((node) => (node.isDirty ? node.id : [])),
      );
    },
  };

  const reply = await syncKeep(
    sync,
    [],
    [
      { id: "list", item: "gloves", checked: true },
      { id: "list", item: "gone", checked: true },
      { id: "plain", item: "gloves", checked: true },
    ],
  );

  expect(reply.ticked).toEqual([{ id: "list", item: "gloves", checked: true }]);
  expect(uploads).toEqual([["gloves"]]);
  expect(reply.notes.find((note) => note.id === "list")?.items).toEqual([
    { id: "gloves", text: "gloves", checked: true, indented: false },
    { id: "rent", text: "rent", checked: true, indented: false },
    { id: "late fee", text: "late fee", checked: false, indented: true },
  ]);
  expect(reply.notes.find((note) => note.id === "plain")?.items).toEqual([]);
});

test("connect saves a private, working token and keeps the old one when Google refuses", async () => {
  const server = google([]);
  const root = mkTmp();
  const options = { authUrl: `${server.url.origin}/auth` };
  const path = join(root, ".secrets", "keep-master-token");

  try {
    await connectKeep(root, "a@example.test", "oauth2_4/fresh", options);
    expect(readFileSync(path, "utf8")).toBe("aas_et/new");
    expect(statSync(path).mode & 0o777).toBe(0o600);

    await expect(connectKeep(root, "a@example.test", "used-up", options)).rejects.toThrow(
      "auth HTTP 403 BadAuthentication",
    );
    expect(readFileSync(path, "utf8")).toBe("aas_et/new");
  } finally {
    server.stop(true);
    rmTmp(root);
  }
});
