import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { indexVault } from "../../src/pkms/indexer.ts";
import { findOrphans } from "../../src/pkms/linker.ts";
import { backlinks, findNotes, sanitize, search } from "../../src/pkms/search.ts";
import { makeVault, mkTmp, rmTmp, writeNote } from "./helpers.ts";

describe("search (ports src/pkms/search.py)", () => {
  const fixture = makeVault();
  indexVault(fixture.vault, fixture.indexDir);
  const indexed = fixture.indexDir;
  afterAll(() => rmTmp(fixture.vault, fixture.indexDir));

  test("search finds note", () => {
    const results = search("gamma", indexed);
    expect(results.map((r) => r.path)).toEqual(["projects/alpha.md"]);
    expect(results[0]!.title).toBe("Alpha Project");
    expect(results[0]!.excerpt).toContain("gamma");
  });

  test("search no results", () => {
    expect(search("zzzznothing", indexed)).toEqual([]);
  });

  test("search respects limit", () => {
    expect(search("note", indexed, { limit: 1 }).length).toBe(1);
  });

  test("hyphenated query does not crash", () => {
    const results = search("external-content", indexed);
    expect(results.map((r) => r.path)).toEqual(["resources/beta.md"]);
  });

  for (const query of ["NEAR(", 'unbalanced "quote', "trailing-", "wild*card ("]) {
    test(`operator-laden query does not crash: ${query}`, () => {
      search(query, indexed);
    });
  }

  test("sanitize quotes every token", () => {
    expect(sanitize("external-content fts5")).toBe('"external-content" "fts5"');
    expect(sanitize('say "hi"')).toBe('"say" """hi"""');
  });

  test("backlinks by stem and path", () => {
    expect(backlinks("beta", indexed)).toEqual(["projects/alpha.md"]);
    expect(backlinks("resources/beta.md", indexed)).toEqual(["projects/alpha.md"]);
    expect(backlinks("no-such-note", indexed)).toEqual([]);
  });

  test("resolve note by stem, full path, and fragment", () => {
    expect(findNotes("beta", indexed)).toEqual(["resources/beta.md"]);
    expect(findNotes("resources/beta.md", indexed)).toEqual(["resources/beta.md"]);
    expect(findNotes("alpha", indexed)).toEqual(["projects/alpha.md"]);
    expect(findNotes("no-such-note", indexed)).toEqual([]);
    expect(findNotes("", indexed)).toEqual([]);
  });

  const f3 = makeVault();
  indexVault(f3.vault, f3.indexDir);
  afterAll(() => rmTmp(f3.vault, f3.indexDir));

  for (const empty of ["", "   ", "\t", "\n  \n"]) {
    test(`empty or whitespace query returns empty list: ${JSON.stringify(empty)}`, () => {
      expect(search(empty, f3.indexDir)).toEqual([]);
    });
  }

  test("nonempty query still matches", () => {
    const result = search("alpha", f3.indexDir);
    expect(result.length).toBe(1);
    expect(result[0]!.path).toBe("projects/alpha.md");
  });
});

interface SeedVault {
  vault: string;
  indexDir: string;
}

describe("resolve_note disambiguation (C3)", () => {
  function seeded(): SeedVault {
    const root = mkTmp();
    const vault = join(root, "vault");

    writeNote(join(vault, "projects", "plan.md"), "The real plan", { title: "Plan" });
    writeNote(join(vault, "a", "myplan.md"), "Only ends in plan", { title: "My Plan" });
    const indexDir = join(root, ".index");
    indexVault(vault, indexDir);

    return { vault, indexDir };
  }

  test("a stem resolves to the exact basename, not a shorter suffix match", () => {
    const { vault, indexDir } = seeded();

    try {
      expect(findNotes("plan", indexDir)).toEqual(["projects/plan.md"]);
      expect(findNotes("projects/plan", indexDir)).toEqual(["projects/plan.md"]);
      expect(findNotes("projects/plan.md", indexDir)).toEqual(["projects/plan.md"]);
    } finally {
      rmTmp(vault, indexDir);
    }
  });

  test("_ and % in the stem are escaped, not treated as wildcards", () => {
    const root = mkTmp();
    const vault = join(root, "vault");

    writeNote(join(vault, "b", "plan-x.md"), "Decoy: the underscore matched it", {
      title: "Decoy",
    });
    writeNote(join(vault, "zzz", "plan_x.md"), "The real note", { title: "Real" });
    writeNote(join(vault, "b", "50-x.md"), "Decoy: the percent matched it", { title: "Decoy 2" });
    writeNote(join(vault, "zzz", "50%.md"), "The real percent note", { title: "Real 2" });
    const indexDir = join(root, ".index");
    indexVault(vault, indexDir);

    try {
      expect(findNotes("plan_x", indexDir)).toEqual(["zzz/plan_x.md"]);
      expect(findNotes("50%", indexDir)).toEqual(["zzz/50%.md"]);
    } finally {
      rmTmp(vault, indexDir);
    }
  });
});

describe("one resolver for lookup, backlinks and orphans", () => {
  const root = mkTmp();
  const vault = join(root, "vault");
  const indexDir = join(root, ".index");
  afterAll(() => rmTmp(root));

  const links = {
    bare: "[[beta]]",
    qualified: "[[resources/beta]]",
    extension: "[[resources/beta.md#Setup|alias]]",
    windows: "[[resources\\beta]]",
    wrongcase: "[[Resources/BETA]]",
    absent: "[[projects/beta]]",
    shared: "[[plan]]",
    nested: "[[reading/thread]]",
    accent: `[[${"café".normalize("NFD")}]]`,
    dotted: "[[v1.2]]",
  };

  for (const note of [
    "beta",
    "resources/beta",
    "a/plan",
    "b/plan",
    "resources/reading/thread",
    "resources/café",
    "resources/v1.2",
    "resources/v1",
  ])
    writeNote(join(vault, `${note}.md`), "text");

  for (const [name, link] of Object.entries(links))
    writeNote(join(vault, "from", `${name}.md`), link);
  indexVault(vault, indexDir);

  test("a folder-qualified link points only at that note, however it is spelled", () => {
    expect(backlinks("resources/beta.md", indexDir)).toEqual([
      "from/extension.md",
      "from/qualified.md",
      "from/windows.md",
      "from/wrongcase.md",
    ]);
    expect(backlinks("beta.md", indexDir)).toEqual(["from/bare.md"]);
    expect(backlinks("beta", indexDir)).toEqual(["from/bare.md"]);
  });

  test("a partial folder, an accent and a dotted name all resolve", () => {
    expect(backlinks("resources/reading/thread", indexDir)).toEqual(["from/nested.md"]);
    expect(backlinks("resources/café.md", indexDir)).toEqual(["from/accent.md"]);
    expect(backlinks("resources/v1.2.md", indexDir)).toEqual(["from/dotted.md"]);
    expect(backlinks("resources/v1.md", indexDir)).toEqual([]);
  });

  test("only links that match no note are orphans, and backlinks can still find them", () => {
    expect(findOrphans(indexDir)).toEqual([
      { target: "projects/beta", sources: ["from/absent.md"] },
    ]);
    expect(findNotes("projects/beta", indexDir)).toEqual([]);
    expect(backlinks("projects/beta", indexDir)).toEqual(["from/absent.md"]);
  });

  test("an ambiguous link is listed for every note it could mean", () => {
    expect(backlinks("a/plan.md", indexDir)).toEqual(["from/shared.md"]);
    expect(backlinks("b/plan.md", indexDir)).toEqual(["from/shared.md"]);
  });

  test("a whole-path match in another case beats a deeper same-case match", () => {
    const other = join(root, "case");
    const caseVault = join(other, "vault");
    writeNote(join(caseVault, "resources", "Plan.md"), "text");
    writeNote(join(caseVault, "archive", "resources", "plan.md"), "text");
    writeNote(join(caseVault, "from.md"), "[[resources/plan]]");
    indexVault(caseVault, join(other, ".index"));
    expect(backlinks("resources/Plan.md", join(other, ".index"))).toEqual(["from.md"]);
    expect(backlinks("archive/resources/plan.md", join(other, ".index"))).toEqual([]);
  });

  test("a name that starts with invisible space is not taken for its trimmed twin", () => {
    const other = join(root, "space");
    const spaceVault = join(other, "vault");
    const spaced = "\u0085Plan.md";
    writeNote(join(spaceVault, "Plan.md"), "text");
    writeNote(join(spaceVault, spaced), "text");
    indexVault(spaceVault, join(other, ".index"));
    expect(findNotes(spaced, join(other, ".index"))).toEqual([spaced]);
    expect(findNotes("\u0085Plan", join(other, ".index"))).toEqual([spaced]);
    expect(findNotes(" Plan ", join(other, ".index"))).toEqual(["Plan.md"]);
  });

  test("lookup returns every namesake until the path is exact", () => {
    expect(findNotes("plan", indexDir)).toEqual(["a/plan.md", "b/plan.md"]);
    expect(findNotes("beta", indexDir)).toEqual(["beta.md", "resources/beta.md"]);
    expect(findNotes("beta.md", indexDir)).toEqual(["beta.md"]);
    expect(findNotes("resources/beta", indexDir)).toEqual(["resources/beta.md"]);
  });
});
