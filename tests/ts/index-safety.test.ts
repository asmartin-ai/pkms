import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { writeCapture } from "../../src/pkms/capture.ts";
import { connect } from "../../src/pkms/db.ts";
import { readEvents } from "../../src/pkms/events.ts";
import { indexVault } from "../../src/pkms/indexer.ts";
import { append, load } from "../../src/pkms/ledger.ts";
import { readSource, setRoute, writeSource } from "../../src/pkms/sources.ts";
import { indexSnapshot, makeVault, mkTmp, rmTmp, type IndexSnapshot } from "./helpers.ts";

function backdate(indexDir: string): void {
  const db = connect(indexDir);

  try {
    db.exec("UPDATE task_seen SET first_seen='2026-05-01'");
  } finally {
    db.close();
  }
}

describe("a failed index run changes nothing", () => {
  let root: string;
  let vault: string;
  let indexDir: string;
  let before: IndexSnapshot;

  beforeEach(() => {
    ({ vault, indexDir } = makeVault());
    root = join(vault, "..");
    indexVault(vault, indexDir);
    backdate(indexDir);
    before = indexSnapshot(indexDir);
  });

  afterEach(() => rmTmp(root));

  test("a missing vault keeps every note and first-seen date, and a retry recovers", () => {
    const away = join(root, "away");
    renameSync(vault, away);
    expect(() => indexVault(vault, indexDir)).toThrow(/ENOENT/);
    expect(indexSnapshot(indexDir)).toEqual(before);
    renameSync(away, vault);
    indexVault(vault, indexDir);
    expect(indexSnapshot(indexDir)).toEqual(before);
  });

  test("an empty vault folder is treated as unmounted, not as every note deleted", () => {
    renameSync(vault, join(root, "away"));
    mkdirSync(vault);
    expect(() => indexVault(vault, indexDir)).toThrow(/Nothing was removed/);
    expect(indexSnapshot(indexDir)).toEqual(before);
  });

  test("a failed write rolls back the notes already written and frees the database", () => {
    const blocker = connect(indexDir);
    blocker.exec(
      "CREATE TRIGGER full_disk BEFORE INSERT ON links WHEN new.target = 'boom' " +
        "BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    blocker.close();
    const withBlocker = indexSnapshot(indexDir);
    writeFileSync(join(vault, "aaa.md"), "- [ ] written before the failure\n");
    writeFileSync(join(vault, "projects", "alpha.md"), "Now links [[boom]].\n");
    rmSync(join(vault, "resources", "beta.md"));
    expect(() => indexVault(vault, indexDir)).toThrow(/disk full/);
    expect(indexSnapshot(indexDir)).toEqual(withBlocker);

    const db = connect(indexDir);
    db.exec("DROP TRIGGER full_disk");
    db.close();
    expect(indexVault(vault, indexDir).notes).toBe(3);
  });
});

describe("operational state around a damaged vault", () => {
  let root: string;
  let vault: string;
  let indexDir: string;

  beforeEach(() => {
    root = mkTmp();
    vault = join(root, "vault");
    indexDir = join(root, ".index");
    mkdirSync(vault);
  });

  afterEach(() => rmTmp(root));

  function routedSource() {
    const path = writeSource(vault, "- [ ] answer the letter\n", {
      source: "email",
      source_id: "letter",
      received_at: "2026-01-01T00:00:00Z",
      route: "pending",
      from: "sender@example.test",
    });

    const note = readSource(vault, path).relativePath;

    const capture = writeCapture("Answer the letter", vault, {
      source: "email",
      extra: { source_note: note },
    });

    setRoute(vault, path, { route: "routed", inbox_note: relative(vault, capture) });

    return { note, path, capture };
  }

  test("a routed source that becomes malformed keeps its route, tasks and first-seen date", () => {
    const { path } = routedSource();
    indexVault(vault, indexDir);
    backdate(indexDir);
    const before = indexSnapshot(indexDir);
    expect(before.routes).toHaveLength(1);
    expect(before.tasks).toHaveLength(1);
    writeFileSync(path, readFileSync(path, "utf8").replace("route: routed", "route: [routed"));
    const log = spyOn(console, "log").mockImplementation(() => {});

    try {
      indexVault(vault, indexDir);
    } finally {
      log.mockRestore();
    }

    expect(indexSnapshot(indexDir)).toEqual(before);
  });

  test("a missing inbox folder is not read as every capture dismissed", () => {
    const { note, capture } = routedSource();
    indexVault(vault, indexDir);
    renameSync(join(vault, "inbox"), join(root, "inbox-away"));
    indexVault(vault, indexDir);
    expect(readEvents(root, { kind: "dismissed" })).toEqual([]);
    renameSync(join(root, "inbox-away"), join(vault, "inbox"));
    unlinkSync(capture);
    indexVault(vault, indexDir);
    expect(readEvents(root, { kind: "dismissed" }).map((event) => event.ref)).toEqual([note]);
  });

  test("moving the whole inbox elsewhere in the vault records each capture as filed", () => {
    const { note } = routedSource();
    indexVault(vault, indexDir);
    renameSync(join(vault, "inbox"), join(vault, "filed"));
    indexVault(vault, indexDir);
    expect(readEvents(root, { kind: "dismissed" })).toEqual([]);
    expect(readEvents(root, { kind: "folded" }).map((event) => event.ref)).toEqual([note]);
  });

  test("a held source is not dismissed because the index still remembers it as routed", () => {
    const { path, capture } = routedSource();
    indexVault(vault, indexDir);
    setRoute(vault, path, { route: "hold" });
    appendFileSync(path, Buffer.from([0xff]));
    unlinkSync(capture);
    const log = spyOn(console, "log").mockImplementation(() => {});

    try {
      indexVault(vault, indexDir);
    } finally {
      log.mockRestore();
    }

    expect(indexSnapshot(indexDir).routes[0]?.route).toBe("routed");
    expect(readEvents(root, { kind: "dismissed" })).toEqual([]);
  });

  test("an ingestion record survives a torn line left by an earlier failed append", () => {
    append(root, "ids.txt", ["one"]);
    writeFileSync(join(root, "ids.txt"), "one\ntw");
    append(root, "ids.txt", ["three"]);
    expect(load(root, "ids.txt").has("three")).toBe(true);
    append(root, "ids.txt", ["four"]);
    expect(readFileSync(join(root, "ids.txt"), "utf8")).toBe("one\ntw\nthree\nfour\n");
  });
});
