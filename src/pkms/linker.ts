import { connect } from "./db.ts";
import { pyStrip } from "./textio.ts";
import { noteLookup } from "./search.ts";
import type { SQLQueryBindings } from "bun:sqlite";

const WIKILINK_RE = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;

export function extractLinks(content: string): string[] {
  const out: string[] = [];

  for (const m of content.matchAll(WIKILINK_RE)) out.push(m[1]!.replace(/\\$/, ""));

  return out;
}

export interface Orphan {
  target: string;
  sources: string[];
}

export function findOrphans(indexDir: string): Orphan[] {
  const db = connect(indexDir);

  try {
    const { linked } = noteLookup(db);
    const targetToSources = new Map<string, Set<string>>();

    for (const row of db
      .query<{ source: string; target: string }, SQLQueryBindings[]>(
        "SELECT source, target FROM links",
      )
      .all()) {
      if (linked(row.target).length > 0) continue;
      const target = pyStrip(row.target);
      let sources = targetToSources.get(target);

      if (!sources) {
        sources = new Set();
        targetToSources.set(target, sources);
      }

      sources.add(row.source);
    }

    return [...targetToSources].map(([target, sources]) => ({
      target,
      sources: [...sources].sort(),
    }));
  } finally {
    db.close();
  }
}
