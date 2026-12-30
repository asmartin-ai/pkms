import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { exchangeSignInToken, Keep, KEEP_PLACES } from "./keep_transport.ts";
import type { KeepPlace, KeepTransportOptions } from "./keep_transport.ts";

export const KeepChangeSchema = z.object({
  id: z.string().min(1),
  to: z.enum(KEEP_PLACES),
  digest: z.string(),
});

export const KeepTickSchema = z.object({
  id: z.string().min(1),
  item: z.string().min(1),
  checked: z.boolean(),
});

export const KeepSyncRequestSchema = z.object({
  changes: z.array(KeepChangeSchema).max(200).default([]),
  ticks: z.array(KeepTickSchema).max(500).default([]),
});

export type KeepTick = z.infer<typeof KeepTickSchema>;

export type KeepChange = z.infer<typeof KeepChangeSchema>;

export type RefusalReason = "missing" | "edited" | "attachments";

export interface RemoteNote {
  id: string;
  server_id: string;
  title: string;
  text: string;
  place: KeepPlace;
  pinned: boolean;
  labels: string[];
  attachments: number;
  items: Array<{ id: string; text: string; checked: boolean; indented: boolean }>;
  created_ms: number;
  edited_ms: number;
  digest: string;
}

export interface KeepSyncReply {
  version: 1;
  applied: string[];
  ticked: KeepTick[];
  refused: Array<{ id: string; reason: RefusalReason }>;
  notes: RemoteNote[];
}

type SyncedNote = ReturnType<Keep["all"]>[number];

function digestOf(note: SyncedNote): string {
  return createHash("sha256")
    .update(JSON.stringify([note.title, note.text, note.attachments.map((blob) => blob.id)]))
    .digest("hex")
    .slice(0, 16);
}

function refusal(note: SyncedNote | undefined, change: KeepChange): RefusalReason | null {
  if (note === undefined) return "missing";

  if (change.to !== "trashed") return null;

  if (note.attachments.length > 0) return "attachments";

  return digestOf(note) === change.digest ? null : "edited";
}

export async function syncKeep(
  keep: Pick<Keep, "all" | "labelNames" | "sync">,
  changes: readonly KeepChange[],
  ticks: readonly KeepTick[] = [],
): Promise<KeepSyncReply> {
  const byId = new Map(
    keep
      .all()
      .filter((note) => !note.deleted)
      .map((note) => [note.id, note] as const),
  );

  const applied: string[] = [];
  const refused: KeepSyncReply["refused"] = [];

  for (const change of changes) {
    const note = byId.get(change.id);
    const reason = refusal(note, change);

    if (reason !== null) {
      refused.push({ id: change.id, reason });
      continue;
    }

    note?.moveTo(change.to);
    applied.push(change.id);
  }

  const ticked = ticks.filter(({ id, item, checked }) => byId.get(id)?.tick(item, checked));

  if (applied.length > 0 || ticked.length > 0) await keep.sync();

  const names = keep.labelNames();

  return {
    version: 1,
    applied,
    ticked,
    refused,
    notes: keep.all().flatMap((note) =>
      note.deleted
        ? []
        : {
            id: note.id,
            server_id: note.serverId ?? "",
            title: note.title,
            text: note.text,
            place: note.place,
            pinned: note.pinned,
            labels: note.labelIds.flatMap((id) => names.get(id) || []),
            attachments: note.attachments.length,
            items: note.checklist.map(({ id, text, checked, indented }) => ({
              id,
              text,
              checked,
              indented,
            })),
            created_ms: note.timestamps.created.getTime(),
            edited_ms: note.timestamps.edited.getTime(),
            digest: digestOf(note),
          },
    ),
  };
}

export async function connectKeep(
  root: string,
  email: string,
  signInToken: string,
  options: KeepTransportOptions = {},
): Promise<void> {
  const masterToken = await exchangeSignInToken(email, signInToken, options);

  await new Keep(email, masterToken, undefined, options).authenticate(null, false);

  const directory = join(root, ".secrets");
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  for (const [name, value] of [
    ["keep-email", email],
    ["keep-master-token", masterToken],
  ] as const) {
    const temporary = join(directory, `.${name}.${randomUUID()}.tmp`);
    writeFileSync(temporary, value, { flag: "wx", mode: 0o600 });
    renameSync(temporary, join(directory, name));
  }
}
