import { makeKeep, withKeepLock } from "../keep_ingest.ts";
import { connectKeep, KeepSyncRequestSchema, syncKeep } from "../keep_remote.ts";
import type { KeepSyncReply } from "../keep_remote.ts";
import { APIException, LoginException } from "../keep_transport.ts";
import { resolveSecret } from "../secrets.ts";
import { parseArgs, str } from "./args.ts";
import { INDEX, root } from "./context.ts";
import { print } from "./output.ts";

type SyncFailure = { error: "setup" | "login" | "busy" | "remote"; message: string };

async function reply(body: KeepSyncReply | SyncFailure): Promise<number> {
  await Bun.write(Bun.stdout, `${JSON.stringify(body)}\n`);

  return "error" in body ? 1 : 0;
}

async function keepSync(): Promise<number> {
  const input = process.stdin.isTTY ? "" : (await Bun.stdin.text()).trim();
  const { changes, ticks } = KeepSyncRequestSchema.parse(JSON.parse(input || "{}"));
  const email = resolveSecret(root(), "keep-email");
  const token = resolveSecret(root(), "keep-master-token");

  if (!email || !token) return reply({ error: "setup", message: "Google Keep isn't connected" });

  try {
    const outcome = await withKeepLock(root(), async () =>
      syncKeep(await makeKeep(email, token, INDEX()), changes, ticks),
    );

    return await reply(
      "busy" in outcome ? { error: "busy", message: "another Keep sync is running" } : outcome,
    );
  } catch (error) {
    if (error instanceof LoginException) return reply({ error: "login", message: error.message });

    if (error instanceof APIException) return reply({ error: "remote", message: error.message });

    throw error;
  }
}

async function keepConnect(argv: string[]): Promise<number> {
  const { flags } = parseArgs(argv, { "--email": "value" });
  const email = str(flags, "--email", "") || resolveSecret(root(), "keep-email");

  if (!email || process.stdin.isTTY) {
    print("usage: pkms keep connect [--email you@example.com] < file-with-oauth_token");
    print("docs/keep-setup.md, Path 2, says where the oauth_token comes from.");

    return 1;
  }

  try {
    await connectKeep(root(), email, (await Bun.stdin.text()).trim());
  } catch (error) {
    if (!(error instanceof LoginException)) throw error;
    print(
      `Google refused the sign-in (${error.message}). The oauth_token works once; get a new one.`,
    );

    return 1;
  }

  print("Google Keep is connected.");

  return 0;
}

export async function cmdKeep([command, ...rest]: string[]): Promise<number> {
  if (command === "sync") return keepSync();

  if (command === "connect") return keepConnect(rest);

  print("usage: pkms keep sync|connect");

  return 1;
}
