import { z } from "zod";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { File } from "node:buffer";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import nunjucks from "nunjucks";
import { createHash } from "node:crypto";
import { writeCapture } from "./capture.ts";
import { attachmentLink, guessExt, mediaDirFor } from "./keep_ingest.ts";
import { extractText } from "./ocr.ts";
import { connect } from "./db.ts";
import { emit } from "./events.ts";
import { pullKeepIfStale } from "./keep_pull.ts";
import { PromotionHandoffSchema, receivePromotion } from "./promote.ts";
import { dismiss, letGo } from "./resurface.ts";
import { search } from "./search.ts";
import { ask, retrieveEvidence, semanticIndex, semanticStatus } from "./rag.ts";
import { readSource } from "./sources.ts";
import { pyStrip } from "./textio.ts";
import { resolveSecret } from "./secrets.ts";
import {
  areaTiles,
  inboxItems,
  readingQueue,
  recognitionCards,
  recentNotes,
  todayView,
} from "./today.ts";
import {
  renderToday,
  renderReadingQueue,
  renderActions,
  renderSearchResults,
  renderRecentNotes,
} from "./web_shell.ts";
import {
  answerPlan,
  completePlan,
  markFreshStartShown,
  readPlan,
  resolveWhen,
  setPlan,
} from "./engagement.ts";
import { loadTuning } from "./route_rules.ts";
import { renderPlanConfirmed, renderPlanPrompt } from "./web_shell.ts";
import {
  SuggestRequestSchema,
  SuggestUnavailableError,
  SyncRequestSchema,
  suggestRoutes,
  syncBookmarks,
} from "./x_bookmarks.ts";

export const CAPTURE_PAGE_TEMPLATE = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pkms capture</title>
<style>
body{font-family:sans-serif;max-width:30em;margin:2em auto;padding:0 1em}
textarea{width:100%;height:6em;font-size:1.1em}
button{font-size:1.2em;padding:.5em 2em;margin-top:.5em}
#ok{color:green;font-weight:bold}
</style></head>
<body><form onsubmit="event.preventDefault();
fetch('/capture'+location.search,{method:'POST',body:document.getElementById('t').value})
.then(r=>r.text()).then(x=>{document.getElementById('ok').textContent=x;document.getElementById('t').value='';document.getElementById('t').focus();})">
<textarea id="t" autofocus placeholder="dump a thought"></textarea><br>
<button>save</button> <span id="ok"></span></form></body></html>`;

const njkEnv = new nunjucks.Environment(null, { autoescape: true });

export function renderCapturePage(): string {
  return njkEnv.renderString(CAPTURE_PAGE_TEMPLATE, {});
}

export const WEB_DIR = resolve(import.meta.dir, "web");

export const MAX_SHARE_FILES = 10;

export const MAX_SHARE_FILE_BYTES = 20 * 1024 * 1024;

export const MAX_SHARE_BODY_BYTES = MAX_SHARE_FILES * MAX_SHARE_FILE_BYTES + 1024 * 1024;

async function readBodyLimited(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) break;
      total += value.byteLength;

      if (total > maxBytes) {
        await reader.cancel().catch(() => {});

        return null;
      }

      chunks.push(value);
    }
  } catch {
    return null;
  }

  const out = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
}

async function parseShareForm(raw: Uint8Array, contentType: string) {
  try {
    return await new Request("http://localhost/share", {
      method: "POST",
      headers: contentType ? { "content-type": contentType } : undefined,
      body: raw,
    }).formData();
  } catch {
    return null;
  }
}

function staticContentType(extension: string): string {
  switch (extension) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".webmanifest":
      return "application/manifest+json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".ico":
      return "image/x-icon";
    default:
      return "application/octet-stream";
  }
}

const JsonValueSchema = z.json();

type JsonValue = z.infer<typeof JsonValueSchema>;

const NumberSchema = z.number();

const EnvelopeSchema = z
  .object({
    text: JsonValueSchema.optional(),
  })
  .passthrough();

type CaptureEnvelope = z.infer<typeof EnvelopeSchema>;

const ResurfaceRequestSchema = z
  .object({
    path: z.string().nullable().optional(),
    action: z.string().nullable().optional(),
  })
  .passthrough();

type ResurfaceRequest = z.infer<typeof ResurfaceRequestSchema>;

const OpenNoteRequestSchema = z
  .object({
    path: z.string().nullable().optional(),
    origin: z.enum(["search", "resurface"]).optional(),
  })
  .passthrough();

type OpenNoteRequest = z.infer<typeof OpenNoteRequestSchema>;

export function resolveToken(root: string, token?: string | null): string {
  if (token) return token;

  const resolved = resolveSecret(root, "capture-token");

  if (resolved !== null) return resolved;

  const secretsDir = join(root, ".secrets");
  const tokenFile = join(secretsDir, "capture-token");
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  const generated = randomBytes(24).toString("base64url");
  writeFileSync(tokenFile, generated, { mode: 0o600 });

  return generated;
}

function tokenMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");

  if (a.length !== b.length) return false;

  return timingSafeEqual(a, b);
}

function isRelativeTo(target: string, root: string): boolean {
  if (target === root) return true;
  const rel = relative(root, target);

  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function safeVaultFile(vault: string, pathKey: string | null): string | null {
  if (!pathKey) return null;
  const rel = pathKey;

  if (isAbsolute(rel)) return null;

  if (rel.split(/[/\\]+/).includes("..")) return null;
  const vaultRoot = resolve(vault);
  const target = resolve(vaultRoot, rel);

  if (!isRelativeTo(target, vaultRoot)) return null;
  let st;

  try {
    st = statSync(target);
  } catch {
    return null;
  }

  if (!st.isFile()) return null;
  let realTarget: string;

  try {
    realTarget = realpathSync(target);
  } catch {
    return null;
  }

  if (!isRelativeTo(realTarget, realpathSync(vaultRoot))) return null;

  if (extname(realTarget) !== ".md") return null;

  return target;
}

export function openNoteFile(path: string): void {
  if (process.platform === "win32") {
    Bun.spawn(["cmd", "/c", "start", "", path], { stdout: "ignore", stderr: "ignore" });

    return;
  }

  const editor = process.env["EDITOR"];

  if (editor) {
    Bun.spawn([editor, path], { stdout: "ignore", stderr: "ignore" });
  } else if (process.env["PKMS_OPEN_COMMAND"]) {
    Bun.spawn([process.env["PKMS_OPEN_COMMAND"], path], { stdout: "ignore", stderr: "ignore" });
  } else {
    Bun.spawn(["xdg-open", path], { stdout: "ignore", stderr: "ignore" });
  }
}

function pyStr(v: JsonValue): string {
  if (v === null) return "None";

  if (v === true) return "True";

  if (v === false) return "False";

  const number = NumberSchema.safeParse(v);

  if (number.success && Number.isInteger(number.data)) return `${number.data}.0`;

  return String(v);
}

export interface MakeServerOptions {
  vault: string;
  indexDir: string;
  host: string;
  port: number;
  token: string;
  openNoteFile?: (path: string) => void;
  pullKeep?: () => Promise<void>;
  shareOcr?: (path: string) => string | null | Promise<string | null>;
}

export function makeServer(opts: MakeServerOptions) {
  if (!opts.token) {
    throw new Error("capture service requires a token — refusing to start open");
  }

  const { vault, indexDir, token } = opts;
  const openNote = opts.openNoteFile ?? openNoteFile;
  const vaultRoot = resolve(vault);
  const root = dirname(vaultRoot);
  const webRoot = resolve(WEB_DIR);

  const send = (status: number, body: string, ctype = "text/plain; charset=utf-8") =>
    new Response(body, { status, headers: { "Content-Type": ctype } });

  const sendJson = <T>(obj: T) => send(200, JSON.stringify(obj), "application/json; charset=utf-8");

  const authed = (req: Request, url: URL) =>
    tokenMatches(req.headers.get("x-capture-token") ?? "", token) ||
    tokenMatches(url.searchParams.get("token") ?? "", token);

  const sameOrigin = (req: Request, url: URL): boolean => {
    const origin = req.headers.get("origin");

    if (origin === "null") return false;

    if (req.headers.get("sec-fetch-site") === "cross-site") return false;

    if (origin === null) return true;

    try {
      return new URL(origin).origin === url.origin;
    } catch {
      return false;
    }
  };

  const isHtmx = (req: Request) => req.headers.get("hx-request") === "true";

  const sendHtmxRefresh = () =>
    new Response("", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "HX-Trigger": "pkms:refresh" },
    });

  const serveStatic = (requestPath: string): Response => {
    let rel = requestPath.slice("/web/".length).replace(/^\/+/, "");

    if (rel === "") rel = "index.html";
    const target = resolve(webRoot, rel);

    if (!isRelativeTo(target, webRoot)) return send(403, "forbidden");
    let st;

    try {
      st = statSync(target);
    } catch {
      return send(404, "not found");
    }

    if (!st.isFile()) return send(404, "not found");
    let realTarget: string;

    try {
      realTarget = realpathSync(target);
    } catch {
      return send(404, "not found");
    }

    if (!isRelativeTo(realTarget, realpathSync(webRoot))) return send(403, "forbidden");
    const ctype = staticContentType(extname(target).toLowerCase());

    return new Response(readFileSync(target), { status: 200, headers: { "Content-Type": ctype } });
  };

  const handleCapture = async (req: Request, url: URL): Promise<Response> => {
    if (!authed(req, url)) return send(403, "bad token");
    const raw = pyStrip(await req.text());
    let text = raw;
    let payload: CaptureEnvelope | null = null;
    const ctype = req.headers.get("content-type") ?? "";

    if (ctype.includes("json")) {
      try {
        const result = EnvelopeSchema.safeParse(JSON.parse(raw));

        if (result.success) {
          payload = result.data;
          text = payload.text === undefined ? raw : pyStr(payload.text);
        }
      } catch {}
    } else if (ctype.includes("form-urlencoded")) {
      text = new URLSearchParams(raw).getAll("text").find((v) => v !== "") ?? raw;
    }

    if (payload && ("version" in payload || "ch_item_id" in payload)) {
      const handoff = PromotionHandoffSchema.safeParse(payload);

      if (!handoff.success)
        return Response.json(
          { error: "Invalid promotion handoff; version 1 is required." },
          { status: 400 },
        );

      try {
        return Response.json(receivePromotion(handoff.data, vault, indexDir));
      } catch (error) {
        return Response.json(
          {
            version: 1,
            state: "unconfirmed",
            delivery_id: handoff.data.delivery_id,
            error: error instanceof Error ? error.message : String(error),
          },
          { status: 500 },
        );
      }
    }

    if (!pyStrip(text)) return send(400, "empty capture");
    const source = url.searchParams.getAll("source").find((v) => v !== "") ?? "web";

    const saved = writeCapture(text, vault, { source, extra: {} });

    if (isHtmx(req)) return sendHtmxRefresh();

    return send(200, `saved ✓ ${basename(saved)}`);
  };

  const handleShare = async (req: Request, url: URL): Promise<Response> => {
    if (!sameOrigin(req, url)) return send(403, "cross-origin share rejected");

    if (!authed(req, url)) {
      return send(
        403,
        "<html><body><p>Share once after opening the PKMS app — its service worker stores the token.</p></body></html>",
        "text/html; charset=utf-8",
      );
    }

    const declared = Number(req.headers.get("content-length") ?? "");

    if (Number.isFinite(declared) && declared > MAX_SHARE_BODY_BYTES)
      return send(413, "share payload too large");

    const raw = await readBodyLimited(req, MAX_SHARE_BODY_BYTES);

    if (raw === null) return send(413, "share payload too large");

    const contentType = req.headers.get("content-type") ?? "";
    const form = await parseShareForm(raw, contentType);

    if (!form) return send(400, "invalid share payload");

    const title = String(form.get("title") ?? "")
      .replace(/\r\n/g, "\n")
      .trim();

    const text = String(form.get("text") ?? "")
      .replace(/\r\n/g, "\n")
      .trim();

    const sharedUrl = String(form.get("url") ?? "")
      .replace(/\r\n/g, "\n")
      .trim();

    const files = form.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);

    if (files.length > MAX_SHARE_FILES) {
      return send(413, `too many files — a share carries at most ${MAX_SHARE_FILES} images`);
    }

    const oversized = files.find((f) => f.size > MAX_SHARE_FILE_BYTES);

    if (oversized) {
      return send(
        413,
        `image too large — ${oversized.name || "share"} is ${oversized.size} bytes; ` +
          `the per-image cap is ${MAX_SHARE_FILE_BYTES} bytes`,
      );
    }

    const lines: string[] = [];

    if (title && !text.includes(title)) lines.push(title);

    if (text) lines.push(text);

    if (sharedUrl && !text.includes(sharedUrl) && sharedUrl !== title) lines.push(sharedUrl);

    let body = lines.join("\n\n");
    const mediaDir = mediaDirFor(root);

    for (const file of files) {
      const data = new Uint8Array(await file.arrayBuffer());
      const sha = createHash("sha256").update(data).digest("hex");
      const ext = guessExt(file.name || "", data) || "";
      mkdirSync(mediaDir, { recursive: true });
      const dest = join(mediaDir, `${sha}${ext}`);

      if (!existsSync(dest)) writeFileSync(dest, data);
      body += `\n\n${attachmentLink(dest)}`;
      const ocr = await (opts.shareOcr ?? extractText)(dest);

      if (ocr === null) body += "\n\n(OCR unavailable)";
      else if (ocr) body += `\n\n${ocr}`;
    }

    if (!body.trim()) body = "(empty share)";
    writeCapture(body, vault, { source: "share" });

    return new Response(null, {
      status: 303,
      headers: { Location: "/web/?saved=share" },
    });
  };

  const readJsonPayload = async <T>(req: Request, schema: z.ZodType<T>): Promise<T | null> => {
    const raw = pyStrip(await req.text());
    let parsed: unknown;

    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    const result = schema.safeParse(parsed);

    return result.success ? result.data : null;
  };

  const ragJson = <T extends object>(body: T, status = 200) =>
    Response.json(body, {
      status,
      headers: { "Cache-Control": "no-store" },
    });

  const handleRag = async (req: Request, url: URL): Promise<Response> => {
    if (!authed(req, url)) return ragJson({ error: "Token required" }, 403);

    if (!sameOrigin(req, url)) return ragJson({ error: "Cross-origin request rejected" }, 403);

    try {
      if (req.method === "GET" && url.pathname === "/api/rag/status") {
        const configured = ["rag-llm-base-url", "rag-llm-api-key", "rag-llm-model"].every((name) =>
          Boolean(resolveSecret(root, name)),
        );

        return ragJson({ ...semanticStatus(vault, indexDir), providerConfigured: configured });
      }

      if (req.method === "GET" && url.pathname === "/api/rag/source") {
        const target = safeVaultFile(vault, url.searchParams.get("ref"));

        if (!target) return ragJson({ error: "Source no longer exists" }, 404);
        const start = Number(url.searchParams.get("start"));
        const end = Number(url.searchParams.get("end"));

        if (
          !Number.isInteger(start) ||
          start < 1 ||
          !Number.isInteger(end) ||
          end < start ||
          end - start > 100
        ) {
          return ragJson({ error: "Invalid citation line range" }, 400);
        }

        const lines = readFileSync(target, "utf8").replace(/\r\n?/g, "\n").split("\n");

        if (end > lines.length)
          return ragJson({ error: "Citation range is stale; search again" }, 409);
        const expected = url.searchParams.get("text");

        if (
          expected &&
          !lines
            .slice(start - 1, end)
            .join("\n")
            .includes(expected)
        ) {
          return ragJson({ error: "Citation text changed; search again" }, 409);
        }

        return ragJson({
          ref: url.searchParams.get("ref"),
          startLine: start,
          endLine: end,
          text: lines
            .slice(start - 1, end)
            .map((line, i) => `${start + i}: ${line}`)
            .join("\n"),
        });
      }

      if (req.method !== "POST") return ragJson({ error: "Not found" }, 404);

      if (url.pathname === "/api/rag/index") {
        const payload = await readJsonPayload(
          req,
          z.object({ offline: z.boolean().default(false) }),
        );

        if (!payload) return ragJson({ error: "Invalid request" }, 400);

        return ragJson(await semanticIndex(vault, indexDir, payload));
      }

      const payload = await readJsonPayload(
        req,
        z.object({
          query: z.string().trim().min(1).max(2000),
          semantic: z.boolean().default(false),
          offline: z.boolean().default(false),
          allowRemote: z.boolean().default(false),
        }),
      );

      if (!payload) return ragJson({ error: "A question of 1–2000 characters is required" }, 400);

      if (url.pathname === "/api/rag/search") {
        return ragJson(await retrieveEvidence(payload.query, vault, indexDir, payload));
      }

      if (url.pathname === "/api/rag/ask") {
        if (!payload.allowRemote || payload.offline) {
          return ragJson(
            {
              error:
                "Ask requires per-query consent to send full evidence text, and is unavailable offline",
            },
            403,
          );
        }

        return ragJson(
          await ask(payload.query, vault, indexDir, {
            ...payload,
            readSecret: (name) => resolveSecret(root, name),
          }),
        );
      }

      return ragJson({ error: "Not found" }, 404);
    } catch (error) {
      return ragJson({ error: error instanceof Error ? error.message : String(error) }, 422);
    }
  };

  const handleResurface = async (req: Request, url: URL): Promise<Response> => {
    if (!authed(req, url)) return send(403, "bad token");
    const payload: ResurfaceRequest | null = await readJsonPayload(req, ResurfaceRequestSchema);

    if (payload === null) return send(400, "invalid json");
    const pathKey = payload.path;
    const action = payload.action;

    if (!pathKey || !action) return send(400, "missing path or action");

    if (action !== "not-now" && action !== "let-go") return send(400, "unknown action");

    const target = safeVaultFile(vault, pathKey);

    if (target === null) return send(404, "not found");
    const safePath = relative(vaultRoot, target).split("\\").join("/");

    if (action === "not-now") {
      const conn = connect(indexDir);

      try {
        dismiss(conn, safePath);
      } finally {
        conn.close();
      }

      emit(root, "resurface_not_now", {
        source: "pkms",
        ref: safePath,
        payload: { path: safePath, action: "not-now" },
      });
    } else {
      letGo(vault, safePath);
      emit(root, "resurface_let_go", {
        source: "pkms",
        ref: safePath,
        payload: { path: safePath, action: "let-go" },
      });
    }

    if (isHtmx(req)) return sendHtmxRefresh();

    return sendJson({ ok: true, action, path: safePath });
  };

  const handlePlan = async (req: Request, url: URL): Promise<Response> => {
    if (!authed(req, url)) return send(403, "bad token");

    const payload: { thing: string | null } | null = await readJsonPayload(
      req,
      z.object({ thing: z.string().trim().min(1) }),
    );

    if (payload === null || !payload.thing) return send(400, "invalid json");
    const plan = setPlan(vault, payload.thing, { source: "web" });
    markFreshStartShown(root);

    const ifThen = loadTuning(root).engagement.if_then;

    if (ifThen.enabled && ifThen.ask_on_plan) {
      emit(root, "prompt_shown", {
        source: "web",
        ref: plan.path,
        payload: { mechanic: "if_then" },
      });

      return send(200, renderPlanPrompt(plan.path), "text/html; charset=utf-8");
    }

    return send(200, renderPlanConfirmed(false), "text/html; charset=utf-8");
  };

  const handlePlanAnswer = async (req: Request, url: URL): Promise<Response> => {
    if (!authed(req, url)) return send(403, "bad token");

    const schema = z.object({
      path: z.string().trim().min(1),
      when: z.string().trim().optional(),
      cue: z.string().trim().optional(),
      skipped: z.boolean().optional(),
      done: z.boolean().optional(),
    });

    const payload: z.infer<typeof schema> | null = await readJsonPayload(req, schema);

    if (payload === null || !payload.path) return send(400, "invalid json");
    const target = safeVaultFile(vault, payload.path);

    if (target === null) return send(404, "not found");
    const rel = relative(vaultRoot, target).split("\\").join("/");

    if (readPlan(vault, rel) === null) return send(404, "not a plan note");

    if (payload.done) {
      completePlan(vault, rel);

      return send(200, renderPlanConfirmed(false), "text/html; charset=utf-8");
    }

    let when: string | undefined;

    if (payload.when) {
      const resolved = resolveWhen(payload.when);

      if (resolved === null) return send(400, "unknown when");

      when = resolved;
    }

    answerPlan(vault, rel, { when, cue: payload.cue, skipped: payload.skipped });

    return send(200, renderPlanConfirmed(payload.skipped === true), "text/html; charset=utf-8");
  };

  const handleOpenNote = async (req: Request, url: URL): Promise<Response> => {
    if (!authed(req, url)) return send(403, "bad token");
    const payload: OpenNoteRequest | null = await readJsonPayload(req, OpenNoteRequestSchema);

    if (payload === null) return send(400, "invalid json");
    const target = safeVaultFile(vault, payload.path ?? null);

    if (target === null) return send(404, "not found");
    openNote(target);
    const safePath = relative(vaultRoot, target).split("\\").join("/");
    const dugOut = payload.origin === "search" && safePath.startsWith("sources/");

    emit(root, "note_opened", {
      source: "pkms",
      ref: safePath,
      payload: { path: safePath, dug_out: dugOut },
    });

    if (payload.origin === "resurface") {
      emit(root, "resurface_act", { source: "pkms", ref: safePath, payload: { path: safePath } });
    }

    if (dugOut) {
      try {
        const rec = readSource(vault, safePath);
        emit(root, "dug_out", {
          source: rec.data.source,
          ref: safePath,
          payload: { source_note: safePath, route: rec.data.route },
        });
      } catch (error) {
        console.error(
          `[ledger] source open: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (isHtmx(req)) return sendHtmxRefresh();

    return sendJson({ ok: true, path: safePath });
  };

  const handleXBookmarks = async (req: Request, url: URL): Promise<Response> => {
    if (!authed(req, url)) return ragJson({ error: "Token required" }, 403);

    if (url.pathname === "/api/x-bookmarks/sync") {
      const parsed = SyncRequestSchema.safeParse(await req.json().catch(() => null));

      if (!parsed.success) return ragJson({ error: "Invalid sync request" }, 400);

      return ragJson(syncBookmarks(root, vaultRoot, parsed.data));
    }

    if (url.pathname === "/api/x-bookmarks/suggest") {
      const parsed = SuggestRequestSchema.safeParse(await req.json().catch(() => null));

      if (!parsed.success) return ragJson({ error: "Invalid suggest request" }, 400);

      try {
        return ragJson({ version: 1, decisions: await suggestRoutes(root, parsed.data.posts) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        return ragJson({ error: message }, error instanceof SuggestUnavailableError ? 409 : 502);
      }
    }

    return ragJson({ error: "Not found" }, 404);
  };

  const fetchHandler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path.startsWith("/api/rag/")) return handleRag(req, url);

    if (req.method === "GET") {
      if (path === "/health") return send(200, "ok");

      if (path.startsWith("/web/")) return serveStatic(path);

      if (!authed(req, url)) return send(403, "token required");

      if (path === "/") {
        return new Response(null, { status: 302, headers: { Location: "/web/" + url.search } });
      }

      if (path === "/capture-page") {
        return send(200, renderCapturePage(), "text/html; charset=utf-8");
      }

      if (path === "/api/today") {
        pullKeepIfStale(root, opts.pullKeep);
        emit(root, "today_opened", { source: "pkms", ref: "today", payload: { surface: "json" } });

        return sendJson(todayView(vault, indexDir));
      }

      if (path === "/api/reading-queue") return sendJson(readingQueue(vault));

      if (path === "/api/recognition-cards") return sendJson(recognitionCards(vault, indexDir));

      if (path === "/api/recent-notes") return sendJson(recentNotes(vault, indexDir));

      if (path === "/api/search") {
        const q = url.searchParams.get("q") ?? "";
        const trimmed = q.trim();

        const results = trimmed ? search(trimmed, indexDir) : [];

        return sendJson(results);
      }

      if (path === "/api/inbox-items") return sendJson(inboxItems(vault));

      if (path === "/api/area-tiles") return sendJson(areaTiles(vault, indexDir));

      if (path === "/partial/today") {
        pullKeepIfStale(root, opts.pullKeep);
        emit(root, "today_opened", { source: "pkms", ref: "today", payload: { surface: "htmx" } });

        return send(200, renderToday(vault, indexDir), "text/html; charset=utf-8");
      }

      if (path === "/partial/reading-queue") {
        return send(200, renderReadingQueue(vault), "text/html; charset=utf-8");
      }

      if (path === "/partial/actions") {
        return send(200, renderActions(vault, indexDir), "text/html; charset=utf-8");
      }

      if (path === "/partial/recent-notes") {
        return send(200, renderRecentNotes(vault, indexDir), "text/html; charset=utf-8");
      }

      if (path === "/partial/search") {
        const q = url.searchParams.get("q") ?? "";

        return send(200, renderSearchResults(q, indexDir), "text/html; charset=utf-8");
      }

      return send(404, "not found");
    }

    if (req.method === "POST") {
      if (path === "/web/share") return handleShare(req, url);

      if (path === "/capture") return handleCapture(req, url);

      if (path === "/api/resurface") return handleResurface(req, url);

      if (path === "/api/open-note") return handleOpenNote(req, url);

      if (path === "/api/plan") return handlePlan(req, url);

      if (path.startsWith("/api/x-bookmarks/")) return handleXBookmarks(req, url);

      if (path === "/api/plan-answer") return handlePlanAnswer(req, url);

      return send(404, "not found");
    }

    return send(501, "unsupported method");
  };

  return Bun.serve({ hostname: opts.host, port: opts.port, fetch: fetchHandler });
}

export function run(
  vault: string,
  root: string,
  opts: { host?: string; port?: number; token?: string } = {},
) {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 8765;
  const token = resolveToken(root, opts.token ?? null);
  const server = makeServer({ vault, indexDir: join(root, ".index"), host, port, token });
  console.log(`pkms capture service on http://${host}:${port}  (inbox: ${join(vault, "inbox")})`);
  console.log(`today-view:  http://${host}:${port}/web/?token=<.secrets/capture-token>`);
  console.log("token: required (X-Capture-Token header or ?token=)");

  return server;
}
