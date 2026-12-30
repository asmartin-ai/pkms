import { openDesk } from "./lib/desk.js";
import { ROUTES } from "./lib/routes.js";

const api = globalThis.browser;

const desk = openDesk({
  storage: api.storage.local,
  fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) }),
});

let line = Promise.resolve();

function inTurn(task) {
  const result = line.then(task);

  line = result.catch(() => {});

  return result;
}

async function writeFolderFile(open) {
  const { ids, body } = open.folderFile();

  if (!ids.length) return { written: 0 };
  const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
  const url = URL.createObjectURL(new Blob([body], { type: "application/json" }));

  try {
    await api.downloads.download({
      url,
      filename: `khaos-bookmarks/x-bookmarks-${stamp}.json`,
      saveAs: false,
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }

  await open.markFiled(ids);

  return { written: ids.length };
}

function openTray() {
  return api.runtime.openOptionsPage();
}

const actions = {
  async start(open) {
    const css = await (await fetch(api.runtime.getURL("content/panel.css"))).text();

    return { css, routes: ROUTES, on: open.settings().on, waiting: open.overview().waiting };
  },
  look: (open, { posts }) => ({ views: open.look(posts), waiting: open.overview().waiting }),
  choose: (open, { post, route }) => open.choose(post, route),
  note: (open, { id, note }) => open.note(id, note),
  undo: (open, { ids }) => open.undo(ids),
  auto: (open, { posts }) => open.auto(posts),
  configure: (open, { patch }) => open.configure(patch),
  sync: (open) => open.sync(),
  file: writeFolderFile,
  overview: (open) => open.overview(),
  tray: openTray,
};

api.runtime.onMessage.addListener((message) => {
  const action = actions[message?.do];

  if (!action) return undefined;

  return inTurn(async () => {
    try {
      return { ok: true, value: await action(await desk, message) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
});

api.action.onClicked.addListener(openTray);

api.commands?.onCommand.addListener((command) => {
  if (command !== "toggle-panels") return;

  inTurn(async () => {
    const open = await desk;

    await open.configure({ on: !open.settings().on });
  });
});

api.alarms.create("sync", { delayInMinutes: 1, periodInMinutes: 15 });

api.alarms.onAlarm.addListener(() =>
  inTurn(async () => {
    const open = await desk;
    const { autoSync, token } = open.settings();

    if (autoSync && token) await open.sync({ settledOnly: true });
  }),
);
