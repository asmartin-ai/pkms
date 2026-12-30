import { ROUTES } from "../lib/routes.js";

const api = globalThis.browser;

const PAGE = 40;

const byId = (id) => document.getElementById(id);

let shown = PAGE;

let state = null;

async function send(request) {
  const reply = await api.runtime.sendMessage(request);

  if (!reply?.ok) throw new Error(reply?.error ?? "The extension didn't answer. Reload this page.");

  return reply.value;
}

function say(text) {
  byId("status").textContent = text;
}

function make(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);

  node.append(...children);

  return node;
}

async function run(work) {
  try {
    await work();
  } catch (error) {
    say(error.message);
  }

  await refresh();
}

function whyLine(record) {
  if (record.problem) return `khaos couldn't store this: ${record.problem}`;
  const parts = [];

  if (record.note) parts.push(record.note);

  if (record.by !== "you") parts.push(`Sorted for you: ${record.why}`);

  if (record.synced) parts.push("Synced");
  else if (record.filed) parts.push("Saved in a file");

  return parts.join(" · ");
}

function postRow(record) {
  const { post } = record;

  const url = post.handle
    ? `https://x.com/${post.handle}/status/${post.id}`
    : `https://x.com/i/web/status/${post.id}`;

  const pick = make("select", { ariaLabel: `Where this post from @${post.handle} goes` });

  for (const { id, label } of ROUTES) {
    pick.append(make("option", { value: id, textContent: label, selected: id === record.route }));
  }

  pick.addEventListener("change", () => run(() => send({ do: "choose", post, route: pick.value })));
  const acts = make("div", { className: "post__acts" }, pick);

  if (!record.known) {
    const undo = make("button", { type: "button", className: "plain", textContent: "Undo" });

    undo.addEventListener("click", () => run(() => send({ do: "undo", ids: [post.id] })));
    acts.append(undo);
  }

  const who = make("p", { className: "post__who" });

  who.append(
    make("a", { href: url, target: "_blank", rel: "noreferrer", textContent: `@${post.handle}` }),
  );
  const why = whyLine(record);

  const row = make(
    "li",
    { className: "post" },
    make("p", {
      className: "post__text",
      dir: "auto",
      textContent: post.text || post.quote || url,
    }),
    who,
  );

  if (why) {
    row.append(
      make("p", {
        className: `post__why${record.problem ? " problem" : ""}`,
        textContent: why,
      }),
    );
  }

  row.append(acts);

  return row;
}

const FILTERS = {
  waiting: (record) => !record.synced,
  auto: (record) => record.by !== "you",
  all: () => true,
};

const EMPTY = {
  waiting: "Nothing waiting. Sort a few posts on your X bookmarks page and they land here.",
  auto: "Nothing sorted for you yet. Use Sort for me on your X bookmarks page.",
  all: "Nothing here yet. Open your X bookmarks and pick a route beside any post.",
};

function learned({ choices, needed, agreed, judged }) {
  if (choices < needed) {
    const left = needed - choices;

    return (
      `It has seen ${choices} of your choices. ` +
      `After ${left} more it can start sorting for you.`
    );
  }

  const record = judged ? ` Its guess matched yours in ${agreed} of the last ${judged}.` : "";

  return `It has learned from ${choices} of your choices.${record}`;
}

function draw() {
  const { records, waiting, connected, settings, lastSync } = state;
  const filter = byId("show").value;
  const matching = records.filter(FILTERS[filter]);

  byId("lede").textContent = waiting
    ? `${waiting} ${waiting === 1 ? "post is" : "posts are"} waiting for khaos`
    : "Your offline folder is clear";
  byId("sub").textContent = lastSync
    ? `Last synced ${new Date(lastSync).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}.`
    : connected
      ? "Sorted posts stay in this browser until you sync."
      : "Sorted posts stay in this browser. Add your PKMS link to sync them.";
  byId("sync").disabled = !connected;
  byId("sync").title = connected ? "" : "Add your PKMS link first";
  byId("file").disabled = waiting === 0;
  byId("list").replaceChildren(...matching.slice(0, shown).map(postRow));
  byId("more").hidden = matching.length <= shown;
  byId("empty").hidden = matching.length > 0;
  byId("empty").textContent = EMPTY[filter];
  byId("learned").textContent = learned(state);
  byId("llm").checked = settings.llm;
  byId("auto-sync").checked = settings.autoSync;

  if (connected && document.activeElement !== byId("url")) {
    byId("url").value = `${settings.baseUrl}/web/?token=${encodeURIComponent(settings.token)}`;
  }
}

async function refresh() {
  state = await send({ do: "overview" });
  draw();
}

byId("show").addEventListener("change", () => {
  shown = PAGE;
  draw();
});

byId("more").addEventListener("click", () => {
  shown += PAGE;
  draw();
});

byId("sync").addEventListener("click", () =>
  run(async () => {
    say("Syncing…");
    const { sent, refused } = await send({ do: "sync" });
    const done = sent ? `Synced ${sent} ${sent === 1 ? "post" : "posts"}.` : "Already up to date.";

    say(refused ? `${done} khaos couldn't store ${refused}.` : done);
  }),
);

byId("file").addEventListener("click", () =>
  run(async () => {
    const { written } = await send({ do: "file" });

    say(`Saved ${written} to khaos-bookmarks in your downloads folder.`);
  }),
);

for (const [id, key] of [
  ["llm", "llm"],
  ["auto-sync", "autoSync"],
]) {
  byId(id).addEventListener("change", (event) =>
    run(() => send({ do: "configure", patch: { [key]: event.target.checked } })),
  );
}

byId("link").addEventListener("submit", (event) => {
  event.preventDefault();
  let link;

  try {
    link = new URL(byId("url").value.trim());
  } catch {
    say("That isn't a link. It should look like http://localhost:8765/web/?token=…");

    return;
  }

  const token = link.searchParams.get("token");

  if (!/^https?:$/.test(link.protocol) || !token) {
    say("The link needs its token at the end: ?token=…");

    return;
  }

  const allowed = api.permissions.request({ origins: [`${link.protocol}//${link.hostname}/*`] });

  run(async () => {
    if (!(await allowed)) throw new Error("Firefox needs your OK to reach that address.");
    await send({ do: "configure", patch: { baseUrl: link.origin, token } });
    say("Saved.");
  });
});

api.storage.onChanged.addListener(() => refresh());

refresh();
