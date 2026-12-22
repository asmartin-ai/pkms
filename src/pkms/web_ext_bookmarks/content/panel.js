(() => {
  const api = globalThis.browser;

  const { onBookmarks, readPost, cells, column, bottomBar } = globalThis.khaosExtract;

  const PANEL_WIDTH = 286;

  const GAP = 12;

  const ROOM = PANEL_WIDTH + GAP * 2;

  const views = new Map();

  const hosts = new Map();

  const editing = new Set();

  const changing = new Set();

  let css = "";

  let routes = [];

  let on = false;

  let activeId = null;

  let clipped = false;

  let shell = null;

  let message = "";

  let batch = [];

  let busy = false;

  let fading = 0;

  let queued = false;

  async function send(request) {
    const reply = await api.runtime.sendMessage(request);

    if (!reply?.ok) throw new Error(reply?.error ?? "The extension was updated. Reload this page.");

    return reply.value;
  }

  function h(tag, props, ...children) {
    const node = document.createElement(tag);

    for (const [key, value] of Object.entries(props ?? {})) {
      if (key.startsWith("on")) {
        node.addEventListener(key.slice(2), (event) => {
          event.stopPropagation();

          if (event.isTrusted) value(event);
        });
      } else if (key in node) node[key] = value;
      else node.setAttribute(key, value);
    }

    node.append(...children.filter((child) => child !== null));

    return node;
  }

  function makeHost(style) {
    const host = document.createElement("div");

    host.style.cssText = style;
    const root = host.attachShadow({ mode: "closed" });
    const body = h("div", null);

    root.append(h("style", { textContent: css }), body);

    for (const type of ["click", "mousedown", "mouseup", "pointerdown", "pointerup"]) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }

    for (const type of ["keydown", "keyup", "keypress"]) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }

    return { host, root, body };
  }

  function say(text, undoable = []) {
    message = text;
    batch = undoable;
    clearTimeout(fading);

    if (text && !busy) fading = setTimeout(() => say(""), 10_000);
    drawShell();
  }

  function fail(error) {
    say(error.message);
  }

  function label(id) {
    return routes.find((route) => route.id === id)?.label ?? id;
  }

  async function refresh(ids) {
    const posts = ids.flatMap((id) => (views.has(id) ? [views.get(id).post] : []));

    if (!posts.length) return;
    const { views: fresh } = await send({ do: "look", posts });

    for (const view of fresh) {
      const known = views.get(view.id);

      if (known) Object.assign(known, { record: view.record, guess: view.guess });
    }

    drawAll();
  }

  function choose(id, route) {
    changing.delete(id);
    const view = views.get(id);

    if (view) send({ do: "choose", post: view.post, route }).then(() => refreshAll(), fail);
  }

  function undo(ids) {
    send({ do: "undo", ids }).then(() => {
      say("Undone.");

      return refreshAll();
    }, fail);
  }

  function refreshAll() {
    return refresh([...views.keys()]);
  }

  async function sort(ids) {
    if (busy) return;
    busy = true;
    say("Sorting…");

    try {
      const posts = ids.flatMap((id) => (views.has(id) ? [views.get(id).post] : []));
      const result = await send({ do: "auto", posts });

      await refreshAll();

      for (const hint of result.hints) {
        const view = views.get(hint.id);

        if (view && !view.record) view.guess = hint.guess;
      }

      busy = false;
      say(outcome(result), result.applied);
      drawAll();
    } catch (error) {
      busy = false;
      fail(error);
    }
  }

  function outcome({ applied, unsure, learning, trouble }) {
    if (trouble) return trouble;

    if (!applied.length && !unsure.length) return "Everything loaded is sorted.";

    if (!applied.length && learning) {
      return `Still learning: ${learning} more ${learning === 1 ? "choice" : "choices"} first.`;
    }

    const parts = [];

    if (applied.length) parts.push(`Sorted ${applied.length}.`);

    if (unsure.length) {
      parts.push(unsure.length === 1 ? "Not sure about 1." : `Not sure about ${unsure.length}.`);
    }

    return parts.join(" ");
  }

  function routeGrid(id, view) {
    const grid = h("div", { className: "routes", role: "group", ariaLabel: "Send this post to" });

    for (const route of routes) {
      const guessed = view.guess?.route === route.id;
      const chosen = view.record?.route === route.id;

      grid.append(
        h(
          "button",
          {
            type: "button",
            className: `route${guessed ? " guess" : ""}${chosen ? " chosen" : ""}`,
            title: `${route.hint} (${route.key})`,
            onclick: () => choose(id, route.id),
          },
          route.label,
        ),
      );
    }

    return grid;
  }

  function openPanel(id, view) {
    const { guess } = view;

    const why = h(
      "span",
      { className: "why", title: guess ? guess.why : "" },
      guess ? h("b", null, `${label(guess.route)}?`) : "",
      guess ? ` ${guess.why}` : "Where does this go?",
    );

    const action = view.record
      ? h(
          "button",
          { type: "button", className: "quiet", onclick: () => stopChanging(id) },
          "Cancel",
        )
      : h(
          "button",
          {
            type: "button",
            className: "quiet",
            title: "Decide this one for me (0)",
            onclick: () => sort([id]),
          },
          "Auto",
        );

    return h(
      "div",
      { className: "panel" },
      h("div", { className: "line" }, why, action),
      routeGrid(id, view),
    );
  }

  function stopChanging(id) {
    changing.delete(id);
    drawAll();
  }

  function saveNote(id, value) {
    editing.delete(id);
    send({ do: "note", id, note: value.trim() }).then(() => refresh([id]), fail);
  }

  function noteField(id, record) {
    let closed = false;

    const finish = (value) => {
      if (closed) return;
      closed = true;
      saveNote(id, value);
    };

    return h("input", {
      className: "note",
      type: "text",
      value: record.note,
      placeholder: record.route === "act" ? "What's the next step?" : "Why this one?",
      ariaLabel: "Note",
      onkeydown: (event) => {
        if (event.key === "Enter") finish(event.target.value);

        if (event.key === "Escape") finish(record.note);
      },
      onblur: (event) => finish(event.target.value),
    });
  }

  function donePanel(id, { record }) {
    const button = (text, run) =>
      h("button", { type: "button", className: "quiet", onclick: run }, text);

    const note = editing.has(id) ? noteField(id, record) : null;
    const auto = record.by !== "you";

    return h(
      "div",
      { className: "panel done" },
      h(
        "div",
        { className: "line" },
        h("span", { className: "mark" }, `✓ ${label(record.route)}`),
        h(
          "span",
          { className: "why", title: record.note || record.why },
          record.note || record.why,
        ),
      ),
      note,
      h(
        "div",
        { className: "acts" },
        auto ? button("Good call", () => choose(id, record.route)) : null,
        button("Change", () => {
          changing.add(id);
          drawAll();
        }),
        button(record.note ? "Edit note" : "Add note", () => {
          editing.add(id);
          drawAll();
        }),
        record.known ? null : button("Undo", () => undo([id])),
      ),
    );
  }

  function panelFor(id) {
    const view = views.get(id);

    return view.record && !changing.has(id) ? donePanel(id, view) : openPanel(id, view);
  }

  function swap(slot, sign, build, focusNote) {
    const held = slot.root.activeElement;

    if (slot.sign === sign || (held?.className === "note" && focusNote)) return;
    slot.sign = sign;
    slot.body.replaceChildren(build());

    if (focusNote) slot.root.querySelector(".note")?.focus();
    else if (held) slot.root.querySelector("button")?.focus({ preventScroll: true });
  }

  function signOf(id) {
    const view = views.get(id);

    return JSON.stringify([id, view?.record, view?.guess, changing.has(id), editing.has(id)]);
  }

  function gutter() {
    const box = column()?.getBoundingClientRect();

    return box ? { left: box.right, room: document.documentElement.clientWidth - box.right } : null;
  }

  function beside() {
    const space = gutter();

    return !clipped && space !== null && space.room >= ROOM;
  }

  function isClipped(host) {
    const edge = host.getBoundingClientRect().right;

    for (let node = host.parentElement; node && node !== document.body; node = node.parentElement) {
      const { overflowX, contain } = getComputedStyle(node);
      const hides = overflowX !== "visible" || /paint|strict|content/.test(contain);

      if (hides && node.getBoundingClientRect().right < edge - 1) return true;
    }

    return false;
  }

  function drawPanel(id) {
    const slot = hosts.get(id);
    const view = views.get(id);

    if (!slot || !view) return;

    if (slot.mode === "edge") {
      const state = view.record ? " done" : "";

      slot.body.className = `edge${id === activeId ? " active" : ""}${state}`;

      return;
    }

    slot.body.className = id === activeId ? "active" : "";
    slot.host.style.zIndex = id === activeId ? "3" : "2";
    swap(slot, signOf(id), () => panelFor(id), editing.has(id));
  }

  function dockLift() {
    const bar = bottomBar()?.getBoundingClientRect();

    return bar && bar.height > 0 && bar.top < innerHeight ? innerHeight - bar.top : 0;
  }

  function drawDock(lift) {
    const view = activeId ? views.get(activeId) : null;

    const about = h(
      "span",
      { className: "about" },
      h("b", null, view ? `@${view.post.handle}` : "Your bookmarks"),
      view ? ` ${view.post.text.replace(/\s+/g, " ").slice(0, 90)}` : "",
    );

    const dock = h(
      "section",
      { className: `dock active${lift ? "" : " floor"}`, ariaLabel: "Sort this bookmark" },
      h("div", { className: "line head" }, about, hideButton()),
      view ? panelFor(activeId) : null,
      h("div", { className: "line" }, sortButton(), status()),
    );

    dock.style.bottom = `${lift}px`;

    return dock;
  }

  function hideButton() {
    return h(
      "button",
      {
        type: "button",
        className: "quiet",
        title: "Hide the sorting panels (Alt+Shift+K)",
        onclick: () => toggle(false),
      },
      "Hide",
    );
  }

  function sortButton() {
    return h(
      "button",
      {
        type: "button",
        className: "sort",
        disabled: busy,
        title: "Sort every post loaded so far",
        onclick: () => sort([...views.keys()]),
      },
      "Sort for me",
    );
  }

  function status() {
    const says = h("span", { className: "says", role: "status", title: message }, message);

    const next = batch.length
      ? h("button", { type: "button", className: "quiet", onclick: () => undo(batch) }, "Undo")
      : h(
          "button",
          {
            type: "button",
            className: "quiet",
            title: "Open the offline folder",
            onclick: () => send({ do: "tray" }).catch(fail),
          },
          "Folder",
        );

    const wrap = document.createDocumentFragment();

    wrap.append(says);

    if (!message || batch.length || !beside()) wrap.append(next);

    return wrap;
  }

  function drawShell() {
    if (!onBookmarks()) {
      shell?.host.remove();
      shell = null;

      return;
    }

    if (!shell) {
      shell = makeHost("position:fixed;inset:0 auto auto 0;width:0;height:0;z-index:2147483000");
    }

    if (!shell.host.isConnected) document.body.append(shell.host);

    if (!on) {
      swap(shell, "tab", showTab, false);

      return;
    }

    const said = JSON.stringify([message, batch, busy]);

    if (!beside()) {
      const lift = dockLift();
      const sign = `dock ${lift} ${said} ${signOf(activeId)}`;

      swap(shell, sign, () => drawDock(lift), activeId !== null && editing.has(activeId));

      return;
    }

    const { left } = gutter();

    swap(shell, `bar ${left} ${said}`, () => drawBar(left + GAP), false);
  }

  function showTab() {
    return h(
      "button",
      {
        type: "button",
        className: "tab",
        title: "Show the sorting panels (Alt+Shift+K)",
        onclick: () => toggle(true),
      },
      "Sort",
    );
  }

  function drawBar(left) {
    const bar = h("section", { className: "bar", ariaLabel: "khaos bookmarks" });

    bar.style.left = `${left}px`;
    bar.style.width = `${PANEL_WIDTH}px`;
    bar.append(sortButton(), status());

    if (!message) bar.append(hideButton());

    return bar;
  }

  function drawAll() {
    for (const id of hosts.keys()) drawPanel(id);
    drawShell();
  }

  function setActive(id) {
    if (id === activeId) return;
    const before = activeId;

    activeId = id;

    if (before) drawPanel(before);

    if (id) drawPanel(id);

    if (!beside()) drawShell();
  }

  function pickActive() {
    const box = shell?.root.querySelector(".dock")?.getBoundingClientRect();
    const middle = (box ? box.top : innerHeight) * 0.42;
    let best = { id: null, distance: Infinity };

    for (const [id, slot] of hosts) {
      const { top, bottom } = slot.cell.getBoundingClientRect();

      const distance =
        top <= middle && bottom >= middle
          ? 0
          : Math.min(Math.abs(top - middle), Math.abs(bottom - middle));

      if (distance < best.distance) best = { id, distance };
    }

    setActive(best.id);
  }

  function clear() {
    for (const { host } of hosts.values()) host.remove();
    hosts.clear();
  }

  function mount(cell, id, mode) {
    const style =
      mode === "edge"
        ? "position:absolute;inset:0 auto 0 0;width:4px;pointer-events:none"
        : `position:absolute;top:1px;left:calc(100% + ${GAP}px);width:${PANEL_WIDTH}px`;

    const slot = { ...makeHost(style), cell, mode };

    if (getComputedStyle(cell).position === "static") cell.style.position = "relative";
    cell.append(slot.host);
    hosts.set(id, slot);

    if (mode === "beside" && isClipped(slot.host)) {
      clipped = true;
      queueScan();
    }
  }

  function scan() {
    queued = false;
    const show = on && onBookmarks();
    const mode = beside() ? "beside" : "edge";

    document.documentElement.toggleAttribute("data-khaos-beside", show && mode === "beside");

    if (!show) {
      clear();
      drawShell();

      return;
    }

    const unseen = [];
    const present = new Set();

    for (const { article, cell } of cells()) {
      const post = readPost(article);

      if (!post) continue;
      present.add(post.id);
      const known = views.get(post.id);

      if (!known) {
        views.set(post.id, { post, record: null, guess: null });
        unseen.push(post.id);
      } else if (post.text.length > known.post.text.length) known.post = post;
      const slot = hosts.get(post.id);

      if (slot && (slot.cell !== cell || slot.mode !== mode || !slot.host.isConnected)) {
        slot.host.remove();
        hosts.delete(post.id);
      }

      if (!hosts.has(post.id)) {
        mount(cell, post.id, mode);
        drawPanel(post.id);
      }
    }

    for (const [id, slot] of hosts) {
      if (present.has(id)) continue;
      slot.host.remove();
      hosts.delete(id);
    }

    if (!activeId || !hosts.has(activeId)) pickActive();

    if (unseen.length) refresh(unseen).catch(fail);
    else drawShell();
  }

  function queueScan() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(scan);
  }

  function toggle(next) {
    send({ do: "configure", patch: { on: next } }).catch(fail);
  }

  function ours(records) {
    return records.every(({ addedNodes, removedNodes }) =>
      [...addedNodes, ...removedNodes].every(
        (node) => node === shell?.host || [...hosts.values()].some(({ host }) => host === node),
      ),
    );
  }

  function typing(event) {
    const slots = shell ? [shell, ...hosts.values()] : [...hosts.values()];

    if (slots.some(({ root }) => root.activeElement?.className === "note")) return true;
    const target = event.composedPath()[0];

    return (
      target instanceof HTMLElement && target.matches("input, textarea, select, [contenteditable]")
    );
  }

  function onKey(event) {
    if (!event.isTrusted || !on || !onBookmarks() || !activeId || typing(event)) return;

    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.repeat) return;
    const route = routes.find(({ key }) => key === event.key);

    if (!route && event.key !== "0") return;
    event.preventDefault();
    event.stopImmediatePropagation();

    if (route) choose(activeId, route.id);
    else sort([activeId]);
  }

  function follow(event) {
    if (!beside()) return;

    for (const [id, { cell }] of hosts) {
      if (cell.contains(event.target)) {
        setActive(id);

        return;
      }
    }
  }

  let settling = 0;

  function onScroll() {
    cancelAnimationFrame(settling);
    settling = requestAnimationFrame(pickActive);
  }

  async function start() {
    const opening = await send({ do: "start" });

    ({ css, routes, on } = opening);
    document.head.append(
      h("style", {
        textContent:
          'html[data-khaos-beside] [data-testid="sidebarColumn"]{visibility:hidden!important}',
      }),
    );

    new MutationObserver((records) => {
      if (!ours(records)) queueScan();
    }).observe(document.body, { childList: true, subtree: true });

    addEventListener("keydown", onKey, true);
    addEventListener("mouseover", follow, { passive: true });
    addEventListener("focusin", follow);
    addEventListener("scroll", onScroll, { passive: true });
    addEventListener("popstate", queueScan);

    addEventListener("resize", () => {
      clipped = false;
      queueScan();
    });

    api.storage.onChanged.addListener((changes) => {
      if (changes.settings) {
        on = changes.settings.newValue?.on ?? on;
        queueScan();
      }

      const touched = Object.keys(changes).flatMap((key) =>
        key.startsWith("p:") && views.has(key.slice(2)) ? [key.slice(2)] : [],
      );

      if (touched.length) refresh(touched).catch(fail);
    });
    queueScan();
  }

  start();
})();
