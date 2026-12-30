import type { Guess, Post } from "./model.js";
import type { RouteId } from "./routes.js";

export interface DeskRecord {
  post: Post;
  route: RouteId;
  by: "you" | "model" | "llm";
  why: string;
  note: string;
  decidedAt: string;
  synced: boolean;
  known: boolean;
  filed: boolean;
  problem: string;
}

export interface DeskView {
  id: string;
  record: DeskRecord | null;
  guess: Guess | null;
}

export interface DeskSettings {
  on: boolean;
  llm: boolean;
  autoSync: boolean;
  baseUrl: string;
  token: string;
}

export interface DeskStorage<T> {
  get(key: null): Promise<{ [key: string]: T }>;
  set(update: { [key: string]: T }): Promise<void>;
  remove(keys: string[]): Promise<void>;
}

export interface AutoResult {
  applied: string[];
  unsure: string[];
  hints: DeskView[];
  learning: number;
  trouble: string;
}

export interface Desk {
  settings(): DeskSettings;
  configure(patch: Partial<DeskSettings>): Promise<void>;
  look(posts: Post[]): DeskView[];
  choose(post: Post, route: RouteId): Promise<DeskView>;
  note(id: string, note: string): Promise<void>;
  undo(ids: string[]): Promise<number>;
  auto(posts: Post[]): Promise<AutoResult>;
  sync(options?: { settledOnly?: boolean }): Promise<{ sent: number; refused: number }>;
  folderFile(): { ids: string[]; body: string };
  markFiled(ids: string[]): Promise<void>;
  overview(): {
    records: DeskRecord[];
    waiting: number;
    connected: boolean;
    settings: DeskSettings;
    choices: number;
    needed: number;
    agreed: number;
    judged: number;
    lastSync: string | null;
  };
}

export const SETTLE_MS: number;

export class OfflineError extends Error {}

export function openDesk<T>(ports: {
  storage: DeskStorage<T>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => Date;
}): Promise<Desk>;
