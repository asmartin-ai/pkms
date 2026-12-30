import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { connect } from "../../src/pkms/db.ts";
import { emit, ledgerPath, readEvents } from "../../src/pkms/events.ts";
import { indexVault } from "../../src/pkms/indexer.ts";
import { buildServer, MCP_CAPTURE_MAX_CHARS, MCP_TOOL_NAMES } from "../../src/pkms/mcp_server.ts";
import { mkTmp, rmTmp, writeNote } from "./helpers.ts";

const roots: string[] = [];

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.close();
  }

  for (const root of roots.splice(0)) rmTmp(root);
});

interface Fixture {
  root: string;
  vault: string;
  indexDir: string;
}

interface ToolResult {
  ok: boolean;
  text: string;
}

interface ToolOutcome {
  isError?: unknown;
  content?: readonly { type: string; text?: string }[];
}

type ToolArgs =
  | { query: string; limit?: number; semantic?: boolean; offline?: boolean; allow_remote?: boolean }
  | { text: string }
  | { since: string }
  | Record<string, never>;

interface Harness {
  client: Client;
  call: (name: string, args?: ToolArgs) => Promise<ToolResult>;
  close: () => Promise<void>;
}

interface ServerOverrides {
  readSecret?: (name: string) => string | null;
}

function outcomeOf(result: ToolOutcome): ToolResult {
  const content = result.content ?? [];
  const first = content[0];

  if (first === undefined || first.type !== "text" || first.text === undefined) {
    throw new Error(`tool call returned no text content: ${JSON.stringify(content)}`);
  }

  return { ok: result.isError !== true, text: first.text };
}

async function attach(fx: Fixture, overrides: ServerOverrides = {}): Promise<Harness> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  const server = buildServer({
    root: fx.root,
    vault: fx.vault,
    indexDir: fx.indexDir,
    readSecret: overrides.readSecret ?? (() => null),
  });

  const client = new Client({ name: "khaos-test", version: "0.0.0" });

  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  const harness: Harness = {
    client,
    call: async (name, args) => {
      const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));

      return outcomeOf(result);
    },
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };

  harnesses.push(harness);

  return harness;
}

function fixture(): Fixture {
  const root = mkTmp();

  roots.push(root);

  const vault = join(root, "vault");
  const indexDir = join(root, ".index");

  writeNote(
    join(vault, "projects", "alpha.md"),
    "alpha quantum dragonfruit\n\n- [ ] open task one\n",
    { title: "Alpha Project", tags: ["project", "active"] },
  );
  writeNote(
    join(vault, "resources", "beta.md"),
    "beta covers the FTS5 external-content table pattern.\n\n- [ ] open task two\n",
    { title: "Beta Note" },
  );
  writeNote(join(vault, "resources", "old-idea.md"), "An old idea worth revisiting one day.\n", {
    title: "Old Idea",
    created: "2026-01-01",
  });
  indexVault(vault, indexDir);

  return { root, vault, indexDir };
}

function offerCounts(indexDir: string): number[] {
  const db = connect(indexDir);

  try {
    const tables = db
      .query<{ name: string }, SQLQueryBindings[]>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'resurface_offers'",
      )
      .all();

    if (tables.length === 0) return [];

    return db
      .query<{ offer_count: number }, SQLQueryBindings[]>(
        "SELECT offer_count FROM resurface_offers",
      )
      .all()
      .map((row) => row.offer_count);
  } finally {
    db.close();
  }
}

function backdate(root: string, ref: string, ts: string): void {
  const db = new Database(ledgerPath(root));

  try {
    db.query("UPDATE events SET ts = ? WHERE ref = ?").run(ts, ref);
  } finally {
    db.close();
  }
}

const SearchRowSchema = z.object({
  path: z.string(),
  title: z.string(),
  excerpt: z.string(),
});

const RoutedRowSchema = z.object({
  path: z.string(),
  source: z.string(),
  reason: z.string(),
  model: z.string(),
  at: z.string(),
});

const TodayPayloadSchema = z.object({
  resurface: z.nullable(z.object({ title: z.string(), question: z.string(), why: z.string() })),
  next_actions: z.array(z.object({ note: z.string(), title: z.string(), text: z.string() })),
});

describe("mcp server", () => {
  test("listTools answers exactly the allowlisted tools, each described", async () => {
    const harness = await attach(fixture());
    const listed = await harness.client.listTools();

    expect(listed.tools.map((tool) => tool.name)).toEqual([...MCP_TOOL_NAMES]);

    for (const tool of listed.tools) {
      expect(tool.description).toBeTruthy();
    }
  });

  test("today returns the fixture briefing and records no resurface offer", async () => {
    const fx = fixture();
    const harness = await attach(fx);
    const outcome = await harness.call("today");

    expect(outcome.ok).toBe(true);

    const view = TodayPayloadSchema.parse(JSON.parse(outcome.text));

    expect(view.next_actions).toContainEqual({
      note: "projects/alpha.md",
      title: "Alpha Project",
      text: "open task one",
    });
    expect(view.resurface).not.toBeNull();

    expect(offerCounts(fx.indexDir).every((count) => count === 0)).toBe(true);
    const kinds = readEvents(fx.root, { limit: -1 }).map((event) => event.kind);

    expect(kinds.some((kind) => kind.includes("resurface") || kind.includes("offer"))).toBe(false);
  });

  test("search returns the indexed note for a distinctive fixture word", async () => {
    const harness = await attach(fixture());
    const outcome = await harness.call("search", { query: "dragonfruit" });

    expect(outcome.ok).toBe(true);

    const rows = SearchRowSchema.array().parse(JSON.parse(outcome.text));

    expect(rows.length).toBe(1);
    expect(rows[0]!.path).toBe("projects/alpha.md");
    expect(rows[0]!.title).toBe("Alpha Project");
    expect(rows[0]!.excerpt).toContain("dragonfruit");
  });

  test("evidence_search returns original lines without any app answer provider", async () => {
    const harness = await attach(fixture(), {
      readSecret: () => {
        throw new Error("No provider needed");
      },
    });

    const result = await harness.call("evidence_search", {
      query: "dragonfruit",
      semantic: true,
      offline: true,
    });

    expect(result.ok).toBe(true);
    const payload = JSON.parse(result.text);
    expect(payload.mode).toBe("lexical");
    expect(payload.warning).toContain("empty");
    expect(payload.evidence[0]).toMatchObject({
      source: "pkms",
      ref: "projects/alpha.md",
      text: "alpha quantum dragonfruit",
      startLine: 7,
      endLine: 7,
    });
  });

  test("ask refuses implicit consent and offline generation", async () => {
    const harness = await attach(fixture(), {
      readSecret: () => {
        throw new Error("Must not read provider configuration");
      },
    });

    const denied = await harness.call("ask", { query: "dragonfruit" });
    expect(denied.ok).toBe(false);
    expect(denied.text).toContain("consent");

    const offline = await harness.call("ask", {
      query: "dragonfruit",
      allow_remote: true,
      offline: true,
    });

    expect(offline.ok).toBe(false);
    expect(offline.text).toContain("Offline");
  });

  test("search rejects out-of-range limits at the boundary", async () => {
    const harness = await attach(fixture());
    const over = await harness.call("search", { query: "dragonfruit", limit: 21 });
    const under = await harness.call("search", { query: "dragonfruit", limit: 0 });

    expect(over.ok).toBe(false);
    expect(under.ok).toBe(false);
  });

  test("capture writes one hermes note per call into the inbox", async () => {
    const fx = fixture();
    const harness = await attach(fx);
    const inbox = join(fx.vault, "inbox");
    const first = await harness.call("capture", { text: "buy oat milk and dragonfruit" });

    expect(first.ok).toBe(true);
    expect(readdirSync(inbox).length).toBe(1);
    expect(JSON.parse(first.text)).toEqual({ path: `inbox/${readdirSync(inbox)[0]}` });

    const note = readFileSync(join(inbox, readdirSync(inbox)[0]!), "utf8");

    expect(note.startsWith("---\n")).toBe(true);
    expect(note).toContain("\nsource: hermes\n");
    expect(note.endsWith("\nbuy oat milk and dragonfruit\n")).toBe(true);

    const second = await harness.call("capture", { text: "second thought" });

    expect(second.ok).toBe(true);
    expect(readdirSync(inbox).length).toBe(2);
  });

  test("capture rejects empty and over-long text without creating the inbox", async () => {
    const fx = fixture();
    const harness = await attach(fx);
    const empty = await harness.call("capture", { text: "" });
    const huge = await harness.call("capture", { text: "x".repeat(MCP_CAPTURE_MAX_CHARS + 1) });

    expect(empty.ok).toBe(false);
    expect(huge.ok).toBe(false);

    expect(existsSync(join(fx.vault, "inbox"))).toBe(false);
  });

  test("routed_since maps routed events newer than the instant, newest first", async () => {
    const fx = fixture();

    emit(fx.root, "routed", {
      source: "email",
      ref: "inbox/old-route.md",
      payload: { source_note: "inbox/old-route.md", reason: "older reason", route_model: "rule" },
    });
    emit(fx.root, "routed", {
      source: "keep",
      ref: "inbox/new-route.md",
      payload: {
        source_note: "inbox/new-route.md",
        reason: "newer route",
        route_model: "llm",
      },
    });
    backdate(fx.root, "inbox/old-route.md", "2026-10-01T00:00:00Z");

    const harness = await attach(fx);
    const outcome = await harness.call("routed_since", { since: "2026-10-05T00:00:00Z" });

    expect(outcome.ok).toBe(true);

    const rows = RoutedRowSchema.array().parse(JSON.parse(outcome.text));

    expect(rows.length).toBe(1);
    expect(rows[0]!.path).toBe("inbox/new-route.md");
    expect(rows[0]!.source).toBe("keep");
    expect(rows[0]!.reason).toBe("newer route");
    expect(rows[0]!.model).toBe("llm");
    expect(Date.parse(rows[0]!.at)).toBeGreaterThan(Date.parse("2026-10-05T00:00:00Z"));
  });

  test("every call emits one agent_tool_called event carrying no arguments", async () => {
    const fx = fixture();
    const harness = await attach(fx);

    const captureText = "a note whose text must stay out of the ledger";
    const captured = await harness.call("capture", { text: captureText });

    expect(captured.ok).toBe(true);

    const failed = await harness.call("ask", { query: "dragonfruit" });

    expect(failed.ok).toBe(false);

    const events = readEvents(fx.root, { kind: "agent_tool_called", limit: -1 });

    expect(events.length).toBe(2);
    expect(events.map((event) => event.payload.tool)).toEqual(["ask", "capture"]);
    expect(events[0]!.payload).toEqual({
      tool: "ask",
      ok: false,
      latency_ms: expect.any(Number),
    });
    expect(events[1]!.payload).toEqual({
      tool: "capture",
      ok: true,
      latency_ms: expect.any(Number),
    });

    for (const event of events) {
      expect(Object.keys(event.payload).sort()).toEqual(["latency_ms", "ok", "tool"]);
      expect(JSON.stringify(event.payload)).not.toContain(captureText);
      expect(JSON.stringify(event.payload)).not.toContain("dragonfruit");
    }
  });
});
