import { existsSync } from "node:fs";
import { join } from "node:path";
import type { InputRamp, RampContext, RampReport } from "../ramp.ts";
import { drainFolder } from "../x_bookmarks.ts";
import { NotConnectedError } from "./email.ts";

export function bookmarksFolder(root: string): string {
  return process.env["PKMS_X_BOOKMARKS_DIR"] || join(root, ".incoming", "x-bookmarks");
}

async function pull(ctx: RampContext): Promise<RampReport> {
  const folder = bookmarksFolder(ctx.root);

  if (!existsSync(folder)) {
    throw new NotConnectedError(
      `no offline folder at ${folder} — set PKMS_X_BOOKMARKS_DIR to the folder the ` +
        "extension saves into; docs/x-bookmarks-setup.md has the setup",
    );
  }

  const report = drainFolder(ctx.root, ctx.vault, folder);
  const skipped = report.skipped + report.rejected;
  const rejected = report.rejected ? `, rejected ${report.rejected}` : "";

  const unreadable = report.unreadable.length
    ? `, unreadable: ${report.unreadable.join(", ")}`
    : "";

  return {
    captured: report.stored,
    skipped,
    line: `x-bookmarks: routed ${report.stored}, already here ${report.skipped}${rejected}${unreadable}`,
  };
}

export const xBookmarksRamp: InputRamp = {
  name: "x-bookmarks",
  description: "Read posts sorted by the X bookmarks extension from its offline folder",
  setupDoc: "docs/x-bookmarks-setup.md",
  secrets: [],
  pull,
};
