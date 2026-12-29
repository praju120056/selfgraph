import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, runCli, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const dir = tempDir("sg-later-cli-");
const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "later"];
const cli = (args: string[]) => runCli([...kuzu, ...args], { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } });
type Diff = { added: string[]; retired: string[] };
type Source = {
  source_id: string;
  status: string;
  result: { counts: { relations: number } } | null;
  source_diff?: Diff;
};
type Synced = { sources: Source[] };
type Ready = { lint: { code: string; sample: string[] }[] };
const waiting = (ready: Ready) => ready.lint.filter((issue) => issue.code === "facts_waiting").map((i) => i.sample);

beforeAll(buildCli);
afterAll(close);

it("saves every file of a sync first, then builds their facts", () => {
  const folder = join(tempDir("sg-later-notes-"), "notes");
  mkdirSync(folder);
  for (const name of ["Alpha", "Beta"]) writeFileSync(join(folder, `${name}.md`), `${name} Tool runs in Oslo.`);
  const args = ["sync", folder, "--facts-later", "--at-once", "2"];
  const first = cli(args).out as Synced;
  expect(first.sources.map((s) => [s.status, s.result!.counts.relations])).toEqual([
    ["added", 1],
    ["added", 1],
  ]);
  expect(cli(args).out).toMatchObject({ sources: [], counts: { unchanged: 2 } });
  writeFileSync(join(folder, "Beta.md"), "Gamma Tool runs in Oslo.");
  expect((cli([...args, "--dry-run"]).out as Synced).sources.map((s) => s.status)).toEqual(["updated"]);
  expect((cli(args).out as Synced).sources.map((s) => s.status)).toEqual(["updated"]);
  expect(cli(["sync", folder, "--at-once", "2"]).err).toContain("field: at_once");
});

it("shows what the build added and what an earlier run left, and refuses flags that do not fit", () => {
  const folder = join(tempDir("sg-later-diff-"), "diff");
  mkdirSync(folder);
  const args = ["sync", folder, "--facts-later"];
  const seen = ["Delta", "Epsilon"].map((name) => {
    writeFileSync(join(folder, "d.md"), `${name} Tool runs in Oslo.`);
    const [source] = (cli(args).out as Synced).sources;
    return [source!.status, source!.source_diff!.added.length, source!.source_diff!.retired.length];
  });
  expect(seen).toEqual([
    ["added", 1, 0],
    ["updated", 1, 1],
  ]);
  writeFileSync(join(folder, "d.md"), "Zeta Tool runs in Oslo.");
  for (const extra of [[], ["--dry-run"]]) {
    expect(cli([...args, "--at-once", "0", ...extra]).err).toContain("at_once must be at least 1");
  }
  expect(waiting(cli(["readiness"]).out as Ready)).toEqual([]);
  cli(["insert", "text", "Zeta Tool runs in Oslo.", "--source-id", "diff/d.md", "--replace-source", "--facts-later"]);
  expect((cli(args).out as Synced).sources).toMatchObject([{ status: "updated", source_diff: { retired: [] } }]);
  writeFileSync(join(folder, "facts.json"), "{}");
  const both = cli(["insert", "text", "Zeta", "--facts-later", "--facts", join(folder, "facts.json")]);
  expect(both.err).toContain("field: facts_later");
});

it("leaves a text to build-facts", () => {
  cli(["insert", "text", "Gamma Tool runs in Oslo.", "--source-id", "g", "--facts-later"]);
  expect(waiting(cli(["readiness"]).out as Ready)).toEqual([["g"]]);
  const built = cli(["build-facts", "--limit", "5"]).out as Synced;
  expect(built.sources.map((s) => [s.source_id, s.status])).toEqual([["g", "added"]]);
  expect(waiting(cli(["readiness"]).out as Ready)).toEqual([]);
});

it("saves a text over MCP and builds its facts", async () => {
  const uri = tempKuzu("sg-later-mcp-");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("later_mcp"), tools: "core" });
  const text = "Mara Lind owns the Billing Service.";
  const saved = (await callTool("insert_text", { text, source_id: "a", facts_later: true })).result;
  expect(saved).toMatchObject({ source_id: "a" });
  expect(waiting((await callTool("check_readiness", {})).result as Ready)).toEqual([["a"]]);
  const built = (await callTool("build_facts", { at_once: 2 })).result as Synced;
  expect(built.sources.map((s) => s.status)).toEqual(["added"]);
  const both = await callTool("insert_text", { text, facts: { entities: [] }, facts_later: true });
  expect(both).toMatchObject({ isError: true, result: { field: "facts_later" } });
});
