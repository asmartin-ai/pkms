import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import * as yaml from "js-yaml";
import { connect, FTS_TRIGGERS, type DB } from "./db.ts";
import { detectSourceFeedback } from "./events.ts";
import { extractLinks } from "./linker.ts";
import { extractTasks, isoLocalDate } from "./tasks.ts";
import { PY_WS, pyStrip } from "./textio.ts";

const FM_BOUNDARY = new RegExp(`^-{3,}[${PY_WS}]*$`, "gm");

const FrontmatterValueSchema: z.ZodType<FrontmatterValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().or(z.nan()),
    z.boolean(),
    z.null(),
    z.array(FrontmatterValueSchema),
    z.record(z.string(), FrontmatterValueSchema),
  ]),
);

export const FrontmatterSchema = z.record(z.string(), FrontmatterValueSchema);

const FrontmatterBooleanSchema = z.boolean();

const FrontmatterNumberSchema = z.number().or(z.nan());

const FrontmatterStringSchema = z.string();

export type FrontmatterValue =
  | string
  | number
  | boolean
  | null
  | FrontmatterValue[]
  | { [key: string]: FrontmatterValue };

export type Frontmatter = z.infer<typeof FrontmatterSchema>;

function parseYaml(s: string): Frontmatter | null {
  const documents: unknown[] = yaml.loadAll(s, { schema: yaml.CORE_SCHEMA, json: true });

  if (documents.length > 1) return null;
  const result = FrontmatterSchema.safeParse(documents[0] ?? {});

  return result.success ? result.data : null;
}

export function loadPost(text: string) {
  const stripped = pyStrip(text);
  const strippedOffset = stripped ? text.indexOf(stripped) : text.length;
  const body = stripped.startsWith("\ufeff") ? stripped.slice(1) : stripped;
  const matches = [...body.matchAll(FM_BOUNDARY)];

  if (matches.length < 2 || matches[0]!.index !== 0) {
    return { data: {}, content: stripped, contentOffset: strippedOffset };
  }

  const first = matches[0]!;
  const second = matches[1]!;
  const fm = body.slice(first.index! + first[0].length, second.index!);
  const data = parseYaml(fm);

  if (data === null) return { data: {}, content: stripped, contentOffset: strippedOffset };
  const rawContent = body.slice(second.index! + second[0].length);
  const content = pyStrip(rawContent);

  const contentOffset =
    strippedOffset +
    (stripped.startsWith("\ufeff") ? 1 : 0) +
    second.index! +
    second[0].length +
    (content ? rawContent.indexOf(content) : rawContent.length);

  return { data, content, contentOffset };
}

function nowIso(): string {
  const d = new Date();
  const ms = String(d.getMilliseconds()).padStart(3, "0");

  return `${d.toISOString().slice(0, 19)}.${ms}000+00:00`;
}

function jsonEscape(s: string): string {
  let out = '"';

  for (const ch of s) {
    const c = ch.codePointAt(0)!;

    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += "\\\\";
    else if (c === 0x08) out += "\\b";
    else if (c === 0x09) out += "\\t";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0c) out += "\\f";
    else if (c === 0x0d) out += "\\r";
    else if (c < 0x20) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else if (c < 0x7f) out += ch;
    else if (c <= 0xffff) out += `\\u${c.toString(16).padStart(4, "0")}`;
    else {
      const hi = 0xd800 + ((c - 0x10000) >> 10);
      const lo = 0xdc00 + ((c - 0x10000) & 0x3ff);
      out += `\\u${hi.toString(16).padStart(4, "0")}\\u${lo.toString(16).padStart(4, "0")}`;
    }
  }

  return out + '"';
}

function jsonDumps(v: FrontmatterValue): string {
  if (v === null) return "null";

  const boolean = FrontmatterBooleanSchema.safeParse(v);

  if (boolean.success) return boolean.data ? "true" : "false";

  const number = FrontmatterNumberSchema.safeParse(v);

  if (number.success) return String(number.data);

  const string = FrontmatterStringSchema.safeParse(v);

  if (string.success) return jsonEscape(string.data);

  if (Array.isArray(v)) return `[${v.map(jsonDumps).join(", ")}]`;
  const parts: string[] = [];

  for (const [k, val] of Object.entries(v)) {
    parts.push(`${jsonEscape(k)}: ${jsonDumps(val)}`);
  }

  return `{${parts.join(", ")}}`;
}

const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeFatal(path: string): string {
  const text = UTF8_FATAL.decode(readFileSync(path));

  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function walkMdFiles(root: string): string[] {
  const out: string[] = [];
  const stack = [root];

  while (stack.length > 0) {
    const dir = stack.pop()!;

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);

      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) out.push(full);
    }
  }

  return out.sort();
}

function stemOf(path: string): string {
  return basename(path).replace(/\.md$/i, "");
}

export const PARSER_VERSION = 1;

export interface IndexStats {
  notes: number;
  links: number;
  tasks: number;
}

export interface IndexOptions {
  verbose?: boolean;
  force?: boolean;
}

export function indexVault(
  vaultRoot: string,
  indexDir: string,
  opts: IndexOptions = {},
): IndexStats {
  const db = connect(indexDir);
  let result: { stats: IndexStats; routedSources: string[] };

  try {
    result = db.transaction(() => refreshIndex(db, vaultRoot, opts)).immediate();
  } finally {
    db.close();
  }

  detectSourceFeedback(dirname(resolve(vaultRoot)), vaultRoot, result.routedSources);

  return result.stats;
}

interface IndexedNote {
  path: string;
  source_hash: string;
  parser_version: number | null;
}

function refreshIndex(db: DB, vaultRoot: string, { verbose = false, force = false }: IndexOptions) {
  const files = walkMdFiles(vaultRoot);

  const indexed = db
    .query<IndexedNote, []>(
      `SELECT n.path, n.source_hash, p.parser_version
       FROM notes n LEFT JOIN parsed_notes p ON p.path = n.path`,
    )
    .all();

  if (files.length === 0 && indexed.length > 0 && !force) {
    throw new Error(
      `No Markdown files in ${vaultRoot}, but the index holds ${indexed.length} notes. ` +
        "Nothing was removed; check that the vault is mounted, or run pkms index --force if it is meant to be empty.",
    );
  }

  const currentHashes = new Map<string, string>();

  for (const note of force ? [] : indexed) {
    if (note.parser_version === PARSER_VERSION) currentHashes.set(note.path, note.source_hash);
  }

  const rebuildAll = currentHashes.size === 0;
  const seen = new Set<string>();
  let readable = 0;
  let unchanged = 0;

  const insertNote = db.query(
    `INSERT INTO notes
       (path, title, created, modified, tags, content, indexed_at, source_hash)
     VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(path) DO UPDATE SET
       title=excluded.title, created=excluded.created,
       modified=excluded.modified, tags=excluded.tags,
       content=excluded.content, indexed_at=excluded.indexed_at, source_hash=excluded.source_hash`,
  );

  const markParsed = db.query("INSERT INTO parsed_notes (path, parser_version) VALUES (?,?)");

  const deleteLinks = db.query("DELETE FROM links WHERE source=?");
  const insertLink = db.query("INSERT OR IGNORE INTO links (source, target) VALUES (?,?)");
  const deleteTasks = db.query("DELETE FROM tasks WHERE note_path=?");

  const insertTask = db.query(
    `INSERT OR IGNORE INTO tasks
       (note_path, line, text, done, state, size, first_action, done_when, hash)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );

  const deleteNote = db.query("DELETE FROM notes WHERE path=?");
  const deleteRoute = db.query("DELETE FROM source_routes WHERE path=?");

  const insertRoute = db.query(
    `INSERT INTO source_routes (path, route) VALUES (?,?)
     ON CONFLICT(path) DO UPDATE SET route=excluded.route`,
  );

  if (rebuildAll) {
    db.exec(
      "DROP TRIGGER IF EXISTS notes_ai; DROP TRIGGER IF EXISTS notes_ad; DROP TRIGGER IF EXISTS notes_au",
    );
  }

  for (const mdPath of files) {
    const rel = relative(vaultRoot, mdPath).replace(/\\/g, "/");
    let post: { data: Frontmatter; content: string };
    let sourceHash: string;
    seen.add(rel);

    try {
      const raw = decodeFatal(mdPath);
      sourceHash = createHash("sha256").update(raw).digest("hex");

      if (currentHashes.get(rel) === sourceHash) {
        readable += 1;
        unchanged += 1;
        continue;
      }

      post = loadPost(raw);
    } catch {
      console.log(`  skipped (unreadable): ${rel}`);
      continue;
    }

    const content = post.content;
    const meta = post.data;
    const isSource = rel.startsWith("sources/");
    const route = meta.route === "routed" ? "routed" : "pending";

    if (isSource) insertRoute.run(rel, route);

    const title = String(meta.title || stemOf(mdPath));
    const tags = jsonDumps(meta.tags || []);
    const created = meta.created === null ? "None" : String(meta.created ?? "");
    const modified = meta.modified === null ? "None" : String(meta.modified ?? "");

    insertNote.run(
      rel,
      title,
      created,
      modified,
      tags,
      content.startsWith("\ufeff") ? "\ufeff" + content : content,
      nowIso(),
      sourceHash,
    );

    deleteLinks.run(rel);

    for (const target of extractLinks(content)) insertLink.run(rel, target);

    deleteTasks.run(rel);

    for (const t of isSource && route !== "routed" ? [] : extractTasks(content)) {
      insertTask.run(
        rel,
        t.line,
        t.text,
        t.done ? 1 : 0,
        t.state,
        t.size,
        t.first_action,
        t.done_when,
        t.hash,
      );
    }

    markParsed.run(rel, PARSER_VERSION);
    readable += 1;

    if (verbose) console.log(`  indexed ${rel}`);
  }

  for (const { path } of indexed) {
    if (seen.has(path)) continue;
    deleteNote.run(path);
    deleteLinks.run(path);
    deleteTasks.run(path);
    deleteRoute.run(path);

    if (verbose) console.log(`  removed ${path}`);
  }

  if (rebuildAll) {
    db.exec("INSERT INTO notes_fts(notes_fts) VALUES('rebuild')");
    db.exec(FTS_TRIGGERS);
  }

  if (verbose && unchanged > 0) console.log(`  unchanged: ${unchanged}`);

  db.query(
    "INSERT OR IGNORE INTO task_seen (note_path, hash, first_seen) SELECT note_path, hash, ? FROM tasks",
  ).run(isoLocalDate(new Date()));

  const totals = db
    .query<Omit<IndexStats, "notes">, []>(
      "SELECT (SELECT COUNT(*) FROM links) AS links, (SELECT COUNT(*) FROM tasks) AS tasks",
    )
    .get()!;

  const routedSources = db
    .query<{ path: string }, []>("SELECT path FROM source_routes WHERE route='routed'")
    .all()
    .map((row) => row.path);

  return { stats: { notes: readable, ...totals }, routedSources };
}
