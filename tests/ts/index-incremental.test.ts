import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { connect, FTS_TRIGGERS } from "../../src/pkms/db.ts";
import { indexVault, PARSER_VERSION, type IndexStats } from "../../src/pkms/indexer.ts";
import { search } from "../../src/pkms/search.ts";
import { readSource, setRoute, writeSource } from "../../src/pkms/sources.ts";
import { staleTasks } from "../../src/pkms/tasks.ts";
import { indexSnapshot, makeVault, rmTmp, writeNote } from "./helpers.ts";

const OLD = "2026-05-01";

describe("incremental index", () => {
  let root: string;
  let vault: string;
  let indexDir: string;

  beforeEach(() => {
    ({ vault, indexDir } = makeVault());
    root = join(vault, "..");
  });

  afterEach(() => rmTmp(root));

  function sql(statement: string): void {
    const db = connect(indexDir);

    try {
      db.exec(statement);
    } finally {
      db.close();
    }
  }

  function edit(note: string, from: string, to: string): void {
    const path = join(vault, note);
    const text = readFileSync(path, "utf8");
    expect(text).toContain(from);
    writeFileSync(path, text.replace(from, to));
  }

  function move(from: string, to: string): void {
    mkdirSync(dirname(join(vault, to)), { recursive: true });
    renameSync(join(vault, from), join(vault, to));
  }

  function rewrittenBy(change: () => void): string[] {
    indexVault(vault, indexDir);
    sql(
      `UPDATE notes SET indexed_at = 'before';
       INSERT INTO parsed_notes SELECT path, ${PARSER_VERSION} FROM notes`,
    );
    change();
    indexVault(vault, indexDir);
    const db = connect(indexDir);

    try {
      return db
        .query<{ path: string }, []>("SELECT path FROM notes WHERE indexed_at != 'before'")
        .all()
        .map((row) => row.path);
    } finally {
      db.close();
    }
  }

  function expectSameAsCleanIndex(stats: IndexStats): void {
    const clean = join(root, "clean");
    rmSync(clean, { recursive: true, force: true });
    cpSync(join(root, ".ledger"), join(clean, ".ledger"), { recursive: true });
    const cleanStats = indexVault(vault, join(clean, ".index"));
    expect(stats).toEqual(cleanStats);
    expect(indexSnapshot(indexDir)).toEqual(indexSnapshot(join(clean, ".index")));
  }

  test("matches a clean full index after every kind of change", () => {
    const source = writeSource(vault, "- [ ] answer the letter about [[beta]]\n", {
      source: "keep",
      source_id: "letter",
      received_at: "2026-01-01T00:00:00Z",
      route: "pending",
    });

    const steps: (() => void)[] = [
      () => {},
      () => edit("projects/alpha.md", "open task one", "open task two"),
      () => edit("projects/alpha.md", "- [ ] open", "- [~] open"),
      () => edit("resources/beta.md", "title: Beta Note", "title: Renamed Note\ntags: [x, é]"),
      () => edit("projects/alpha.md", "[[beta]]", "[[beta]] [[beta]] [[resources/beta]]"),
      () => move("projects/alpha.md", "archive/deep/alpha.md"),
      () => writeNote(join(vault, "projects", "alpha.md"), "A new note at the old path\n"),
      () => rmSync(join(vault, "resources", "beta.md")),
      () => setRoute(vault, source, { route: "routed" }),
      () => setRoute(vault, source, { route: "noise" }),
      () => setRoute(vault, source, { route: "routed" }),
      () => rmSync(source),
    ];

    for (const step of steps) {
      step();
      expectSameAsCleanIndex(indexVault(vault, indexDir));
      sql(`UPDATE task_seen SET first_seen = '${OLD}'`);
    }

    expectSameAsCleanIndex(indexVault(vault, indexDir, { force: true }));
  });

  test("rewrites only the edited note, and nothing when the vault is unchanged", () => {
    expect(rewrittenBy(() => {})).toEqual([]);
    expect(rewrittenBy(() => edit("projects/alpha.md", "open task one", "open task six"))).toEqual([
      "projects/alpha.md",
    ]);
  });

  test("notices a same-size edit whose timestamp was put back", () => {
    const path = join(vault, "projects", "alpha.md");
    const { atime, mtime, size } = statSync(path);

    expect(
      rewrittenBy(() => {
        edit("projects/alpha.md", "open task one", "open task six");
        utimesSync(path, atime, mtime);
        expect(statSync(path).size).toBe(size);
      }),
    ).toEqual(["projects/alpha.md"]);
  });

  test("restores first-seen rows for unchanged notes when the ledger lost them", () => {
    indexVault(vault, indexDir);
    const before = indexSnapshot(indexDir).seen;
    expect(before).toHaveLength(3);
    sql("DELETE FROM task_seen WHERE note_path = 'projects/alpha.md'");
    indexVault(vault, indexDir);
    expect(indexSnapshot(indexDir).seen).toEqual(before);
  });

  test("keeps an old first-seen date through skipped, edited and forced runs", () => {
    indexVault(vault, indexDir);
    sql(`UPDATE task_seen SET first_seen = '${OLD}'`);
    indexVault(vault, indexDir);
    edit("projects/alpha.md", "Alpha references", "Alpha still references");
    indexVault(vault, indexDir);
    indexVault(vault, indexDir, { force: true });
    const db = connect(indexDir);

    try {
      expect(staleTasks(db, { today: new Date(2026, 5, 1) }).map((task) => task.text)).toEqual([
        "open task one",
        "open task two",
      ]);
    } finally {
      db.close();
    }
  });

  test("reparses unchanged notes written under older parser rules", () => {
    indexVault(vault, indexDir);
    const before = indexSnapshot(indexDir);
    sql(
      `UPDATE tasks SET text = 'old rules';
       UPDATE parsed_notes SET parser_version = ${PARSER_VERSION - 1}`,
    );
    indexVault(vault, indexDir);
    expect(indexSnapshot(indexDir)).toEqual(before);
  });

  test("does not trust rows that a version 7 indexer wrote after the upgrade", () => {
    writeNote(join(vault, "projects", "table.md"), "| [[beta\\|label]] |\n");
    indexVault(vault, indexDir);
    const before = indexSnapshot(indexDir);
    sql(
      `DROP TRIGGER notes_ai; DROP TRIGGER notes_ad; DROP TRIGGER notes_au;
       DELETE FROM source_routes;
       INSERT INTO notes (path, title, created, modified, tags, content, indexed_at, source_hash)
         SELECT path, title, created, modified, tags, content, indexed_at, source_hash
         FROM notes WHERE true
         ON CONFLICT(path) DO UPDATE SET title=excluded.title, source_hash=excluded.source_hash;
       DELETE FROM links WHERE source = 'projects/table.md';
       INSERT INTO links (source, target) VALUES ('projects/table.md', 'beta\\');
       INSERT INTO notes_fts(notes_fts) VALUES('rebuild');
       ${FTS_TRIGGERS}`,
    );
    expect(indexSnapshot(indexDir).links).not.toEqual(before.links);
    indexVault(vault, indexDir);
    expect(indexSnapshot(indexDir)).toEqual(before);
  });

  test("restores a route that a version 7 indexer dropped while the source was malformed", () => {
    const source = writeSource(vault, "A letter\n", {
      source: "keep",
      source_id: "letter",
      received_at: "2026-01-01T00:00:00Z",
      route: "routed",
    });

    indexVault(vault, indexDir);
    sql("DELETE FROM source_routes");
    indexVault(vault, indexDir);
    expect(indexSnapshot(indexDir).routes).toEqual([
      { path: readSource(vault, source).relativePath, route: "routed" },
    ]);
  });

  test("--force repairs rows and full-text entries that a skipping run trusts", () => {
    indexVault(vault, indexDir);
    const before = indexSnapshot(indexDir);
    sql("DROP TRIGGER notes_au; UPDATE notes SET content = 'damaged' WHERE path LIKE '%alpha.md'");
    expect(() => indexSnapshot(indexDir)).toThrow();
    indexVault(vault, indexDir, { force: true });
    expect(indexSnapshot(indexDir)).toEqual(before);
    expect(search("gamma", indexDir).map((row) => row.path)).toEqual(["projects/alpha.md"]);
  });

  test("--force accepts a vault that is meant to be empty", () => {
    indexVault(vault, indexDir);
    rmSync(vault, { recursive: true });
    mkdirSync(vault);
    expect(indexVault(vault, indexDir, { force: true })).toEqual({ notes: 0, links: 0, tasks: 0 });
    expect(indexSnapshot(indexDir).terms).toEqual([]);
  });

  test("a version 7 index upgrades in place and keeps embeddings and first-seen dates", () => {
    indexVault(vault, indexDir);
    const before = indexSnapshot(indexDir);
    sql(
      `UPDATE task_seen SET first_seen = '${OLD}';
       INSERT INTO rag_sources VALUES ('projects/alpha.md', 'hash', 'model');
       UPDATE notes SET title = 'stale' WHERE path LIKE '%beta.md';
       DROP TRIGGER parsed_notes_updated;
       DROP TRIGGER parsed_notes_deleted;
       DROP TRIGGER parsed_notes_unrouted;
       DROP TABLE parsed_notes;
       PRAGMA user_version = 7`,
    );
    indexVault(vault, indexDir);

    expect(indexSnapshot(indexDir)).toEqual({
      ...before,
      seen: before.seen.map((row) => ({ ...row, first_seen: OLD })),
    });

    const db = connect(indexDir);

    try {
      expect(db.query("SELECT path FROM rag_sources").all()).toEqual([
        { path: "projects/alpha.md" },
      ]);
    } finally {
      db.close();
    }
  });
});
