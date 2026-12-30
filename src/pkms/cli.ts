import { rampNames, findRamp } from "./ramps/index.ts";
import {
  cmdIndex,
  cmdSemanticIndex,
  cmdAsk,
  cmdEvents,
  cmdSearch,
  cmdBacklinks,
  cmdTasks,
  cmdResurface,
  cmdToday,
  cmdDaily,
  cmdNew,
} from "./cli/vault-commands.ts";
import { cmdCapture, cmdPromote } from "./cli/capture-commands.ts";
import {
  cmdDid,
  cmdPlan,
  cmdStreak,
  cmdAnalyze,
  cmdEngagementTick,
} from "./cli/engagement-commands.ts";
import { cmdRoute, cmdIngestRamp, INGEST_COMMANDS } from "./cli/ingest-commands.ts";
import { cmdKeep } from "./cli/keep-commands.ts";
import { cmdDiscordBot } from "./cli/discord-commands.ts";
import { cmdServe, cmdMcp } from "./cli/serve.ts";
import { print } from "./cli/output.ts";
import { cmdMigrateDurableState } from "./cli/state-commands.ts";

export { projectRoot, setRoot } from "./cli/context.ts";

export { serveOptions, type ServeOptions } from "./cli/serve.ts";

type CliCommandHandler = (argv: string[]) => number | Promise<number>;

const COMMANDS = new Map<string, CliCommandHandler>([
  ["index", cmdIndex],
  ["semantic-index", cmdSemanticIndex],
  ["ask", cmdAsk],
  ["migrate-durable-state", cmdMigrateDurableState],
  ["events", cmdEvents],
  ["route", cmdRoute],
  ["search", cmdSearch],
  ["backlinks", cmdBacklinks],
  ["tasks", cmdTasks],
  ["resurface", cmdResurface],
  ["did", cmdDid],
  ["capture", cmdCapture],
  ["today", cmdToday],
  ["promote", cmdPromote],
  ["serve", cmdServe],
  ["daily", cmdDaily],
  ["new", cmdNew],
  ["plan", cmdPlan],
  ["streak", cmdStreak],
  ["analyze", cmdAnalyze],
  ["engagement-tick", cmdEngagementTick],
  ["mcp", cmdMcp],
  ["keep", cmdKeep],
]);

export async function main(argv: string[] = Bun.argv.slice(2)): Promise<number> {
  const [cmd, ...rest] = argv;

  if (!cmd || wantsHelp(cmd)) {
    printUsage();

    return 0;
  }

  if (rest.some(wantsHelp)) {
    const row = USAGE.find(([name]) => name === cmd);

    if (row) print(usageLine(row));
    else printUsage();

    return 0;
  }

  if (cmd === "ingest") {
    const sub = rest[0];

    if (sub === undefined) {
      print(`[dim]ingest ramps:[/dim] ${rampNames()} (plus keep-sweep)`);

      return 0;
    }

    const handler = INGEST_COMMANDS.get(sub);

    if (handler !== undefined) return await handler(rest.slice(1));

    if (findRamp(sub) !== null) return await cmdIngestRamp(sub);

    print(`[yellow]unknown ingest command[/yellow] — one of: ${rampNames()}, keep-sweep`);

    return 1;
  }

  if (cmd === "discord-bot") return cmdDiscordBot(rest);
  const fn = COMMANDS.get(cmd);

  if (!fn) {
    print(`[yellow]unknown command:[/yellow] ${cmd}`);
    printUsage();

    return 1;
  }

  return await fn(rest);
}

const USAGE: readonly (readonly [string, string])[] = [
  ["index", "Update the index from the vault; --force rebuilds all of it (--verbose)"],
  [
    "semantic-index",
    "Incrementally embed current Markdown (--offline/--status); first run downloads the pinned model",
  ],
  [
    "ask",
    "Grounded answer (--allow-remote sends question and full evidence to configured provider; --semantic/--offline)",
  ],
  ["migrate-durable-state", "Inspect legacy state; --apply moves it out of the index"],
  ["events", "Inspect the operational ledger (--since/--kind)"],
  ["route", "Route pending archives (--source/--limit/--dry-run)"],
  [
    "search",
    "Full-text search (--raw); opt-in --semantic returns cited hybrid evidence (--offline)",
  ],
  ["backlinks", "Show notes that link to a given note"],
  ["tasks", "One next action per note (--all/--stash/--stale/--done)"],
  ["resurface", "Up to three curious questions (--not-now/--let-go)"],
  ["did", "Log a done thing"],
  ["plan", "Plan a thing for a time (--when)"],
  ["streak", "Days in a row with something done"],
  ["analyze", "Weekly engagement report (--week)"],
  ["engagement-tick", "Send due reminders and the daily brief"],
  ["capture", "Dump a thought into vault/inbox/"],
  ["today", "The front door briefing"],
  ["promote", "Promote a hoarded Reddit thread into the vault"],
  ["serve", "Run the capture endpoint (--host/--port/--token)"],
  ["ingest", `Pull side-door captures into the inbox (${rampNames()}|keep-sweep)`],
  ["keep", "Google Keep for other apps: sync (JSON in and out) or connect"],
  ["discord-bot", "Run the Discord capture bot"],
  ["daily", "Open or create today's daily note (--open/--no-open)"],
  ["new", "Create a new note (--folder)"],
  ["mcp", "Serve the khaos MCP tools over stdio (for Hermes)"],
];

function usageLine([name, text]: readonly [string, string]): string {
  return `  ${name.padEnd(11)} ${text}`;
}

function wantsHelp(arg: string | undefined): boolean {
  return arg === "--help" || arg === "-h";
}

function printUsage(): void {
  print("Personal Knowledge Management System");
  print();
  print("Commands:");

  for (const row of USAGE) print(usageLine(row));
}

if (import.meta.main) {
  main().then((code) => {
    if (code !== 0) process.exit(code);
  });
}
