(() => {
  const STATUS = /\/([A-Za-z0-9_]{1,30})\/status\/(\d{5,25})/;

  const QUOTE = 'div[role="link"]';

  function readable(node) {
    let text = "";

    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) text += child.data;
      else if (child.nodeName === "IMG") text += child.alt;
      else if (child.nodeName === "BR") text += "\n";
      else text += readable(child);
    }

    return text;
  }

  function textOf(node) {
    return node ? readable(node).trim() : "";
  }

  function siteOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  }

  function linksIn(article, own) {
    const links = new Set();
    const sites = new Set();

    for (const anchor of article.querySelectorAll('[data-testid="tweetText"] a[href]')) {
      if (!own(anchor) || !/^https?:\/\/t\.co\//.test(anchor.href)) continue;
      const shown = readable(anchor).trim();
      const full = /^https?:\/\//.test(shown) ? shown : `https://${shown}`;
      const site = siteOf(full.replace(/…$/, ""));

      links.add(shown.endsWith("…") || !site ? anchor.href : full);

      if (site) sites.add(site);
    }

    for (const anchor of article.querySelectorAll('[data-testid="card.wrapper"] a[href^="http"]')) {
      if (!own(anchor)) continue;
      const label = `${anchor.getAttribute("aria-label") ?? ""} ${anchor.textContent}`;
      const site = /(?:^|\s)(?:From\s+)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?=\s|$)/i.exec(label)?.[1];

      if (site) sites.add(site.toLowerCase().replace(/^www\./, ""));

      if (!links.size) links.add(anchor.href);
    }

    return { links: [...links], sites: [...sites] };
  }

  function mediaIn(article, own) {
    const media = new Set();

    const video = [
      ...article.querySelectorAll('[data-testid="videoPlayer"], [data-testid="videoComponent"]'),
    ].some(own);

    for (const image of article.querySelectorAll('[data-testid="tweetPhoto"] img[src]')) {
      if (own(image) && image.src.startsWith("https://pbs.twimg.com/")) media.add(image.src);
    }

    let kind = "";

    if (video) kind = "video";
    else if (media.size) kind = "image";

    return { media: [...media], media_type: kind };
  }

  function readPost(article) {
    const own = (node) => !article.contains(node.closest(QUOTE));
    const stamp = [...article.querySelectorAll('a[href*="/status/"] time')].find(own);
    const match = STATUS.exec(stamp?.closest("a").getAttribute("href") ?? "");

    if (!match) return null;
    const texts = [...article.querySelectorAll('[data-testid="tweetText"]')];
    const quoted = texts.find((node) => !own(node));
    const name = article.querySelector('[data-testid="User-Name"] a[href]');

    return {
      id: match[2],
      handle: match[1] === "i" ? "" : match[1],
      name: textOf(name),
      text: textOf(texts.find(own)),
      quote: textOf(quoted),
      ...linksIn(article, own),
      ...mediaIn(article, own),
      created_at: stamp.dateTime || null,
    };
  }

  globalThis.khaosExtract = {
    onBookmarks: () => /^\/i\/bookmarks(\/|$)/.test(location.pathname),
    readPost,
    cells: () =>
      [...document.querySelectorAll('article[data-testid="tweet"]')].map((article) => ({
        article,
        cell: article.closest('[data-testid="cellInnerDiv"]') ?? article.parentElement,
      })),
    column: () => document.querySelector('[data-testid="primaryColumn"]'),
    bottomBar: () => document.querySelector('[data-testid="BottomBar"]'),
  };
})();
