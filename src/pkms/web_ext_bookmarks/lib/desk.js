import { MIN_CHOICES, SURE_AT, predict, train } from "./model.js";
import { ROUTE_IDS } from "./routes.js";

export const SETTLE_MS = 2 * 60_000;

const SEND_BATCH = 100;

const ASK_BATCH = 20;

const SCORE_WINDOW = 30;

const DEFAULTS = {
  on: true,
  llm: false,
  autoSync: true,
  baseUrl: "http://localhost:8765",
  token: "",
};

export class OfflineError extends Error {}

const TEXT_MAX = 30_000;

function cut(text) {
  return text.length > TEXT_MAX ? text.slice(0, TEXT_MAX - 1) + "…" : text;
}

function wire(record) {
  const { post } = record;

  return {
    id: post.id,
    handle: post.handle,
    name: post.name.slice(0, 200),
    text: cut(post.text),
    quote: cut(post.quote),
    links: post.links.slice(0, 30),
    sites: post.sites.slice(0, 30),
    media: post.media.slice(0, 10),
    media_type: post.media_type,
    created_at: post.created_at,
    route: record.route,
    by: record.by,
    why: record.why.slice(0, 300),
    note: record.note.slice(0, 4000),
    decided_at: record.decidedAt,
  };
}

function unwire(item) {
  const { route, by, why, note, decided_at: decidedAt, ...post } = item;

  return {
    post,
    route,
    by,
    why,
    note,
    decidedAt,
    synced: true,
    known: true,
    filed: false,
    problem: "",
  };
}

export async function openDesk({ storage, fetch, now = () => new Date() }) {
  const saved = await storage.get(null);
  const settings = { ...DEFAULTS, ...saved.settings };
  let cursor = saved.cursor ?? { base: "", rev: 0 };
  let score = saved.score ?? [];
  let lastSync = saved.lastSync ?? null;
  let model = null;
  const records = new Map();

  for (const [key, value] of Object.entries(saved)) {
    if (key.startsWith("p:")) records.set(key.slice(2), value);
  }

  const currentModel = () => {
    if (!model) {
      const mine = [...records.values()]
        .filter((record) => record.by === "you")
        .sort((a, b) => a.decidedAt.localeCompare(b.decidedAt));

      model = train(mine);
    }

    return model;
  };

  const put = async (changed) => {
    const update = {};

    for (const record of changed) {
      records.set(record.post.id, record);
      update[`p:${record.post.id}`] = record;
    }

    await storage.set(update);
  };

  const stampAfter = (previous) => {
    const at = now().getTime();

    return new Date(Math.max(at, previous ? Date.parse(previous.decidedAt) + 1 : at)).toISOString();
  };

  const makeRecord = (post, route, by, why) => {
    const previous = records.get(post.id);

    return {
      post: previous?.post.text.length > post.text.length ? previous.post : post,
      route,
      by,
      why,
      note: previous?.note ?? "",
      decidedAt: stampAfter(previous),
      synced: false,
      known: previous?.known ?? false,
      filed: false,
      problem: "",
    };
  };

  const view = (post) => {
    const record = records.get(post.id) ?? null;

    return { id: post.id, record, guess: record ? null : predict(currentModel(), post) };
  };

  const request = async (path, body) => {
    if (!settings.token) throw new OfflineError("Connect khaos first: add your PKMS link below.");
    let response;

    try {
      response = await fetch(`${settings.baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Capture-Token": settings.token },
        body: JSON.stringify(body),
      });
    } catch {
      throw new OfflineError(
        `Couldn't reach khaos at ${settings.baseUrl}. Your choices are safe in the offline folder.`,
      );
    }

    if (response.status === 403)
      throw new Error("khaos didn't accept the token. Paste a fresh link.");

    if (response.status === 404)
      throw new Error("This PKMS is too old to sync bookmarks. Update it.");
    const reply = await response.json().catch(() => null);

    if (!response.ok || !reply)
      throw new Error(reply?.error ?? `khaos answered ${response.status}.`);

    return reply;
  };

  const waiting = () => [...records.values()].filter((record) => !record.synced);

  const absorb = async (reply, sent) => {
    const changed = [];

    for (const result of reply.results) {
      const record = records.get(result.id);

      if (!record || record.decidedAt !== sent.get(result.id)) continue;

      if (result.state === "rejected") {
        changed.push({ ...record, problem: result.error ?? "khaos couldn't store this one." });
      } else changed.push({ ...record, synced: true, known: true, problem: "" });
    }

    if (changed.length) await put(changed);

    const incoming = reply.changes.filter((item) => {
      const known = records.get(item.id);

      return (
        ROUTE_IDS.includes(item.route) &&
        (!known ||
          known.decidedAt < item.decided_at ||
          (known.decidedAt === item.decided_at && known.route !== item.route))
      );
    });

    if (incoming.length) {
      await put(incoming.map(unwire));
      model = null;
    }

    cursor = { base: settings.baseUrl, rev: reply.cursor };
    await storage.set({ cursor });
  };

  const sync = async ({ settledOnly = false } = {}) => {
    const cutoff = now().getTime() - SETTLE_MS;

    const queue = waiting().filter(
      (record) => !settledOnly || (!record.problem && Date.parse(record.decidedAt) <= cutoff),
    );

    if (cursor.base !== settings.baseUrl) cursor = { base: settings.baseUrl, rev: 0 };
    let sentCount = 0;
    let refused = 0;
    let more = true;

    while (queue.length || more) {
      const batch = queue.splice(0, SEND_BATCH);
      const sent = new Map(batch.map((record) => [record.post.id, record.decidedAt]));

      const reply = await request("/api/x-bookmarks/sync", {
        version: 1,
        since: cursor.rev,
        items: batch.map(wire),
      });

      await absorb(reply, sent);
      const rejected = reply.results.filter((result) => result.state === "rejected").length;

      refused += rejected;
      sentCount += batch.length - rejected;
      more = reply.more;
    }

    lastSync = now().toISOString();
    await storage.set({ lastSync });

    return { sent: sentCount, refused };
  };

  const ask = async (posts) => {
    const decisions = [];

    for (let at = 0; at < posts.length; at += ASK_BATCH) {
      const batch = posts.slice(at, at + ASK_BATCH);

      try {
        const reply = await request("/api/x-bookmarks/suggest", { version: 1, posts: batch });

        decisions.push(...reply.decisions);
      } catch (error) {
        return { decisions, trouble: error.message };
      }
    }

    return { decisions, trouble: "" };
  };

  return {
    settings: () => ({ ...settings }),

    async configure(patch) {
      Object.assign(settings, patch);
      await storage.set({ settings: { ...settings } });
    },

    look: (posts) => posts.map(view),

    async choose(post, route) {
      if (!ROUTE_IDS.includes(route)) throw new Error("Unknown route");
      const previous = records.get(post.id);

      if (previous?.by !== "you") {
        const guessed = previous?.route ?? predict(currentModel(), post).route;

        score = [...score, guessed === route ? 1 : 0].slice(-SCORE_WINDOW);
        await storage.set({ score });
      }

      await put([makeRecord(post, route, "you", "")]);
      model = null;

      return view(post);
    },

    async note(id, note) {
      const record = records.get(id);

      if (!record || record.note === note) return;
      await put([{ ...record, note, decidedAt: stampAfter(record), synced: false, filed: false }]);
    },

    async undo(ids) {
      const removable = ids.filter((id) => records.get(id)?.known === false);

      for (const id of removable) records.delete(id);
      await storage.remove(removable.map((id) => `p:${id}`));
      model = null;

      return removable.length;
    },

    async auto(posts) {
      const open = posts.filter((post) => !records.has(post.id));
      const applied = [];
      const unsure = [];

      for (const post of open) {
        const guess = predict(currentModel(), post);

        if (guess.sure) applied.push(makeRecord(post, guess.route, "model", guess.why));
        else unsure.push(post);
      }

      let trouble = "";
      const hints = [];

      if (unsure.length && settings.llm) {
        const byId = new Map(unsure.map((post) => [post.id, post]));
        const asked = await ask(unsure);

        trouble = asked.trouble;

        for (const { id, route, reason, confidence } of asked.decisions) {
          const post = byId.get(id);

          if (!post || records.has(id)) continue;

          if (confidence >= SURE_AT) applied.push(makeRecord(post, route, "llm", reason));
          else
            hints.push({
              id,
              record: null,
              guess: { route, confidence, why: reason, sure: false },
            });
        }
      }

      if (applied.length) await put(applied);
      const done = new Set(applied.map((record) => record.post.id));

      return {
        applied: [...done],
        unsure: open.filter((post) => !done.has(post.id)).map((post) => post.id),
        hints,
        learning: Math.max(0, MIN_CHOICES - currentModel().choices),
        trouble,
      };
    },

    sync,

    folderFile() {
      const queue = waiting();

      return {
        ids: queue.map((record) => record.post.id),
        body: JSON.stringify({ version: 1, items: queue.map(wire) }, null, 2),
      };
    },

    async markFiled(ids) {
      const changed = [];

      for (const id of ids) {
        const record = records.get(id);

        if (record && !record.synced) changed.push({ ...record, filed: true });
      }

      await put(changed);
    },

    overview: () => ({
      records: [...records.values()].sort((a, b) => b.decidedAt.localeCompare(a.decidedAt)),
      waiting: waiting().length,
      connected: Boolean(settings.token),
      settings: { ...settings },
      choices: currentModel().choices,
      needed: MIN_CHOICES,
      agreed: score.reduce((sum, value) => sum + value, 0),
      judged: score.length,
      lastSync,
    }),
  };
}
