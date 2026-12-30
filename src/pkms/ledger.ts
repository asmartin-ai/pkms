import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { appendText, pyStrip, readText } from "./textio.ts";

export function load(indexDir: string, name: string): Set<string> {
  const p = join(indexDir, name);

  if (!existsSync(p)) return new Set();
  const ids = new Set<string>();

  for (const ln of readText(p).split("\n")) {
    const s = pyStrip(ln);

    if (s) ids.add(s);
  }

  return ids;
}

function endsMidLine(path: string): boolean {
  if (!existsSync(path)) return false;
  const fd = openSync(path, "r");

  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);

    return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

export function append(indexDir: string, name: string, ids: Iterable<string>): void {
  mkdirSync(indexDir, { recursive: true });
  const p = join(indexDir, name);
  let chunk = endsMidLine(p) ? "\n" : "";

  for (const nid of ids) chunk += `${nid}\n`;
  appendText(p, chunk);
}
