import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "../../src/pkms/db.ts";

export function mkTmp() {
  return mkdtempSync(join(tmpdir(), "pkms-ts-"));
}

export function rmTmp(...paths: string[]) {
  for (const p of paths) rmSync(p, { recursive: true, force: true });
}

export function writeNote(
  path: string,
  body: string,
  opts: { title?: string; tags?: string[]; created?: string } = {},
) {
  const dir = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));
  mkdirSync(dir, { recursive: true });
  const fmLines: string[] = [];

  if (opts.title !== undefined) fmLines.push(`title: ${opts.title}`);
  fmLines.push(`created: ${opts.created ?? "2026-06-01"}`);

  if (opts.tags !== undefined) fmLines.push(`tags: [${opts.tags.join(", ")}]`);
  const fm = fmLines.join("\n");
  writeFileSync(path, `---\n${fm}\n---\n\n${body}`, "utf8");

  return path;
}

export function makeVault() {
  const root = mkTmp();
  const vault = join(root, "vault");
  const indexDir = join(root, ".index");

  writeNote(
    join(vault, "projects", "alpha.md"),
    "Alpha references [[beta]] and [[gamma|the gamma note]].\n\n- [ ] open task one\n- [x] finished task\n",
    { title: "Alpha Project", tags: ["project", "active"] },
  );

  writeNote(
    join(vault, "resources", "beta.md"),
    "Beta covers the FTS5 external-content table pattern.\n\n- [ ] open task two\n",
    { title: "Beta Note" },
  );

  const daily = join(vault, "daily", "2026-06-01.md");
  mkdirSync(join(vault, "daily"), { recursive: true });
  writeFileSync(daily, "Plain daily note, no frontmatter at all.", "utf8");

  return { vault, indexDir };
}

type SnapshotRow = Record<string, string | number | null>;

export interface IndexSnapshot {
  notes: SnapshotRow[];
  links: SnapshotRow[];
  tasks: SnapshotRow[];
  routes: SnapshotRow[];
  seen: SnapshotRow[];
  terms: SnapshotRow[];
  triggers: SnapshotRow[];
}

export function indexSnapshot(indexDir: string): IndexSnapshot {
  const db = connect(indexDir);

  try {
    db.exec("INSERT INTO notes_fts(notes_fts, rank) VALUES ('integrity-check', 1)");
    db.exec("CREATE VIRTUAL TABLE temp.terms USING fts5vocab(main, notes_fts, instance)");
    const rows = (sql: string) => db.query<SnapshotRow, []>(sql).all();

    return {
      notes: rows(
        "SELECT path, title, created, modified, tags, content, source_hash FROM notes ORDER BY path",
      ),
      links: rows("SELECT source, target FROM links ORDER BY source, target"),
      tasks: rows(
        `SELECT note_path, line, text, done, state, size, first_action, done_when, hash
         FROM tasks ORDER BY note_path, line`,
      ),
      routes: rows("SELECT path, route FROM source_routes ORDER BY path"),
      seen: rows("SELECT note_path, hash, first_seen FROM task_seen ORDER BY note_path, hash"),
      terms: rows(
        `SELECT t.term, n.path, t.col, t.offset FROM temp.terms t JOIN notes n ON n.id = t.doc
         ORDER BY t.term, n.path, t.col, t.offset`,
      ),
      triggers: rows("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name"),
    };
  } finally {
    db.close();
  }
}
