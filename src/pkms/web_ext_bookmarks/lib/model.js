import { ROUTE_IDS } from "./routes.js";

export const MIN_CHOICES = 12;

export const SURE_AT = 0.7;

const MAX_EXAMPLES = 1500;

const EPOCHS = 30;

const PULL_TO_PRIOR = 0.004;

const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can could did do does for from get got had has have he her " +
    "his how i if in into is it its just like me more my no not of on one or our out she so some " +
    "than that the their them then there these they this to too up us was we were what when which " +
    "who will with would you your http https www com co rt via amp"
  ).split(" "),
);

const PRIORS = [
  ["act", 1.1, "word", "apply deadline register signup rsvp hiring sale expires tonight tomorrow"],
  ["act", 0.7, "word", "today ends grab submit"],
  ["reference", 1, "word", "guide tutorial cheatsheet docs tool tools library tips explained"],
  ["reference", 1.3, "site", "github.com gitlab.com huggingface.co npmjs.com pypi.org"],
  ["life-os", 1.1, "word", "habit habits routine productivity adhd planning workflow goals"],
  ["read", 1, "word", "essay article thread longread interview podcast paper chapter"],
  ["read", 1.2, "site", "youtube.com youtu.be substack.com medium.com arxiv.org nytimes.com"],
  ["fun", 1.2, "word", "meme memes lol lmao funny joke cute"],
  ["fun", 0.5, "has", "video"],
  ["read", 0.5, "has", "long"],
  ["let-go", 0.8, "word", "giveaway airdrop follow retweet promo"],
];

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

function words(text) {
  const found = new Set();
  const plain = text.replace(/https?:\/\/\S+/g, " ").toLowerCase();

  for (const { segment, isWordLike } of segmenter.segment(plain)) {
    if (!isWordLike || STOPWORDS.has(segment)) continue;

    if (/^[\p{ASCII}]$/u.test(segment) || /^\d+$/.test(segment)) continue;
    found.add(segment);
  }

  return [...found];
}

function siteOf(value) {
  return value.toLowerCase().replace(/^www\./, "");
}

export function features(post) {
  const list = [{ key: "bias", kind: "bias", name: "", x: 0.5 }];
  const add = (kind, name, x) => list.push({ key: `${kind}:${name}`, kind, name, x });
  const vocabulary = words(`${post.text} ${post.quote ?? ""}`);
  const share = 1 / Math.sqrt(Math.max(vocabulary.length, 4));

  for (const word of vocabulary) add("word", word, share * 1.6);

  if (post.handle) add("from", post.handle.toLowerCase(), 1);

  for (const site of new Set((post.sites ?? []).map(siteOf))) add("site", site, 1);

  if (post.media_type) add("has", post.media_type, 0.5);

  if (post.text.length > 280) add("has", "long", 0.5);

  if (!post.media_type && !(post.sites ?? []).length) add("has", "words-only", 0.3);

  return list;
}

function priorWeights() {
  const weights = new Map();

  for (const [route, strength, kind, names] of PRIORS) {
    for (const name of names.split(" ")) {
      const key = `${kind}:${name}`;
      const row = weights.get(key) ?? ROUTE_IDS.map(() => 0);

      row[ROUTE_IDS.indexOf(route)] = strength;
      weights.set(key, row);
    }
  }

  return weights;
}

const PRIOR = priorWeights();

const ZERO = ROUTE_IDS.map(() => 0);

function probabilities(weights, list) {
  const scores = ROUTE_IDS.map(() => 0);

  for (const { key, x } of list) {
    const row = weights.get(key);

    if (row) for (let c = 0; c < scores.length; c++) scores[c] += row[c] * x;
  }

  const top = Math.max(...scores);
  const raised = scores.map((score) => Math.exp(score - top));
  const total = raised.reduce((sum, value) => sum + value, 0);

  return raised.map((value) => value / total);
}

export function train(examples) {
  const weights = new Map([...PRIOR].map(([key, row]) => [key, [...row]]));
  const counts = new Map();
  const totals = ROUTE_IDS.map(() => 0);

  const rows = examples
    .slice(-MAX_EXAMPLES)
    .map(({ post, route }) => ({ list: features(post), target: ROUTE_IDS.indexOf(route) }))
    .filter(({ target }) => target >= 0);

  for (const { list, target } of rows) {
    totals[target] += 1;

    for (const { key } of list) {
      const row = counts.get(key) ?? ROUTE_IDS.map(() => 0);

      row[target] += 1;
      counts.set(key, row);

      if (!weights.has(key)) weights.set(key, [...ZERO]);
    }
  }

  for (let epoch = 0; epoch < EPOCHS; epoch++) {
    const rate = 0.7 / (1 + epoch * 0.12);

    for (let step = 0; step < rows.length; step++) {
      const { list, target } = rows[epoch % 2 ? rows.length - 1 - step : step];
      const guess = probabilities(weights, list);

      for (const { key, x } of list) {
        const row = weights.get(key);
        const rest = PRIOR.get(key) ?? ZERO;

        for (let c = 0; c < row.length; c++) {
          const error = guess[c] - (c === target ? 1 : 0);

          row[c] -= rate * (error * x + PULL_TO_PRIOR * (row[c] - rest[c]));
        }
      }
    }
  }

  return { weights, counts, totals, choices: rows.length };
}

function describe({ kind, name }, here, all) {
  if (all >= 2 && here > 0) {
    const tally = `${here} of ${all}`;

    if (kind === "from") return `${tally} @${name} posts`;

    if (kind === "site") return `${tally} ${name} links`;

    if (kind === "word") return `${tally} with “${name}”`;
  }

  if (all > 0 && here > 0 && kind === "from") return `like another @${name} post`;

  if (kind === "site") return `links to ${name}`;

  if (kind === "word") return `mentions “${name}”`;

  if (name === "video") return "it has a video";

  if (name === "long") return "it is a long post";

  return "";
}

function reasonFor(model, list, winner) {
  let best = { gain: 0.05, text: "" };

  for (const feature of list) {
    const row = model.weights.get(feature.key);

    if (!row) continue;
    const average = row.reduce((sum, value) => sum + value, 0) / row.length;
    const gain = (row[winner] - average) * feature.x;

    if (gain <= best.gain) continue;
    const seen = model.counts.get(feature.key) ?? ZERO;
    const all = seen.reduce((sum, value) => sum + value, 0);
    const text = describe(feature, seen[winner], all);

    if (text) best = { gain, text };
  }

  if (best.text) return best.text;

  return model.totals[winner] > 0 ? "a loose match to your past choices" : "a first guess";
}

function recognised(model, list) {
  return list.some(({ key, kind }) => {
    if (kind === "bias" || kind === "has") return false;
    const seen = model.counts.get(key);

    return seen !== undefined && seen.reduce((sum, value) => sum + value, 0) >= 2;
  });
}

export function predict(model, post) {
  const list = features(post);
  const spread = probabilities(model.weights, list);
  const winner = spread.indexOf(Math.max(...spread));
  const confidence = recognised(model, list) ? spread[winner] : spread[winner] * 0.6;

  return {
    route: ROUTE_IDS[winner],
    confidence,
    why: reasonFor(model, list, winner),
    sure: model.choices >= MIN_CHOICES && confidence >= SURE_AT,
  };
}
