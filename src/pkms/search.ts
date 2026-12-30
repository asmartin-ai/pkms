import { dirname, resolve } from "node:path";
import { connect, type DB } from "./db.ts";
import type { SQLQueryBindings } from "bun:sqlite";
import { emit } from "./events.ts";
import { pyStrip } from "./textio.ts";

const SQL = `SELECT n.path, n.title, snippet(notes_fts, 2, '[', ']', '…', 20) AS excerpt
          FROM notes_fts f
          JOIN notes n ON n.id = f.rowid
          WHERE notes_fts MATCH ?
          ORDER BY rank
          LIMIT ?`;

export interface SearchRow {
  path: string;
  title: string;
  excerpt: string;
}

export function sanitize(query: string): string {
  return query
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replaceAll('"', '""')}"`)
    .join(" ");
}

export function stemOf(ref: string): string {
  const name = ref.split(/[\\/]/).pop() ?? "";

  return name.replace(/\.md$/i, "");
}

export function search(
  query: string,
  indexDir: string,
  opts: { limit?: number; raw?: boolean } = {},
): SearchRow[] {
  const { limit = 20, raw = false } = opts;

  if (!query.trim()) return [];
  const db = connect(indexDir);

  try {
    let rows: SearchRow[];

    if (raw) {
      try {
        rows = db.query<SearchRow, SQLQueryBindings[]>(SQL).all(query, limit);
      } catch {
        rows = db.query<SearchRow, SQLQueryBindings[]>(SQL).all(sanitize(query), limit);
      }
    } else {
      rows = db.query<SearchRow, SQLQueryBindings[]>(SQL).all(sanitize(query), limit);
    }

    emit(dirname(resolve(indexDir)), "search_executed", {
      source: "pkms",
      ref: query,
      payload: {
        query,
        hits: rows.length,
        has_source_hits: rows.some((row) => row.path.startsWith("sources/")),
      },
    });

    return rows;
  } finally {
    db.close();
  }
}

interface NamedNote {
  path: string;
  key: string;
}

interface Candidates {
  key: string;
  notes: NamedNote[];
}

export interface NoteLookup {
  matching: (ref: string) => string[];
  linked: (ref: string) => string[];
}

function cleanReference(ref: string): string {
  return pyStrip(ref).replaceAll("\\", "/");
}

function noteKey(path: string): string {
  return `/${path.replace(/\.md$/i, "")}`.normalize("NFC");
}

function foldedName(key: string): string {
  return key.slice(key.lastIndexOf("/") + 1).toLowerCase();
}

export function noteLookup(db: DB): NoteLookup {
  const paths = new Set<string>();
  const byName = new Map<string, NamedNote[]>();

  for (const { path } of db.query<{ path: string }, []>("SELECT path FROM notes").all()) {
    const key = noteKey(path);
    const name = foldedName(key);
    const namesakes = byName.get(name);
    paths.add(path);

    if (namesakes) namesakes.push({ path, key });
    else byName.set(name, [{ path, key }]);
  }

  const candidates = (ref: string): Candidates => {
    for (const form of [ref, cleanReference(ref)]) {
      const key = noteKey(form);

      if (paths.has(form)) return { key, notes: [{ path: form, key }] };
      const suffix = key.toLowerCase();

      const notes = (byName.get(foldedName(key)) ?? []).filter((note) =>
        note.key.toLowerCase().endsWith(suffix),
      );

      if (notes.length > 0) return { key, notes };
    }

    return { key: "", notes: [] };
  };

  const closestNotes = (ref: string, { key, notes }: Candidates): NamedNote[] => {
    if (!cleanReference(ref).includes("/")) return notes;
    const fullPath = notes.filter((note) => note.key.toLowerCase() === key.toLowerCase());

    return fullPath.length > 0 ? fullPath : notes;
  };

  return {
    matching: (ref) => closestNotes(ref, candidates(ref)).map((note) => note.path),
    linked: (ref) => {
      const { key, notes } = candidates(ref);
      const fullPath = notes.filter((note) => note.key.toLowerCase() === key.toLowerCase());
      const closest = fullPath.length > 0 ? fullPath : notes;
      const sameCase = closest.filter((note) => note.key.endsWith(key));

      return (sameCase.length > 0 ? sameCase : closest).map((note) => note.path);
    },
  };
}

export function findNotes(ref: string, indexDir: string): string[] {
  const db = connect(indexDir);

  try {
    return noteLookup(db).matching(ref).sort();
  } finally {
    db.close();
  }
}

export function backlinks(ref: string, indexDir: string): string[] {
  const db = connect(indexDir);

  try {
    const { linked } = noteLookup(db);
    const notes = new Set(linked(ref));
    const missingKey = noteKey(cleanReference(ref)).toLowerCase();

    const pointsHere = (target: string): boolean =>
      notes.size > 0
        ? linked(target).some((path) => notes.has(path))
        : noteKey(cleanReference(target)).toLowerCase() === missingKey;

    const sources = new Set<string>();

    const sourcesOf = db.query<{ source: string }, [string]>(
      "SELECT source FROM links WHERE target=?",
    );

    for (const { target } of db
      .query<{ target: string }, []>("SELECT DISTINCT target FROM links")
      .all()) {
      if (!pointsHere(target)) continue;

      for (const { source } of sourcesOf.all(target)) sources.add(source);
    }

    return [...sources].sort();
  } finally {
    db.close();
  }
}
