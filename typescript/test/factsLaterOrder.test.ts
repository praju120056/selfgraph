import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { preferenceId, relationId, SelfGraph, SQLiteStore } from "../src/index.js";
import { deepEqual } from "../src/internal/py.js";

const SQLITE = Boolean(process.getBuiltinModule?.("node:sqlite"));
type Case = { texts: Record<string, string[]>; supersede?: boolean; steps: string[] };
const CASES: Record<string, Case> = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/facts_later_cases.json", import.meta.url), "utf8"),
);
const ONE_CITY = {
  entities: [{ name: "Team" }, { name: "City" }],
  relations: [{ type: "LEADS_TO", from: { types: ["Team"], max_count: 1 } }],
};

const finish = async (graph: SelfGraph, limit: number | null) => {
  for (const saved of (await graph.insert.waiting()).slice(0, limit ?? undefined)) {
    const passage = await graph.store.getNode(graph.namespace, "Chunk", `${saved.source_version}:chunk:0`);
    await graph.insert.text(passage!.text as string, { source_id: saved.source_id });
  }
};

/** The facts of a text of the shared cases, dated with the mark when there is one. */
function stated(text: string[], mark?: string) {
  const aliases = text.filter((line) => line.startsWith("alias ")).map((line) => line.slice(6));
  const facts = { entities: [] as object[], relations: [] as object[], preferences: [] as object[] };
  for (const line of text.slice(0, text.length - aliases.length)) {
    const [said = "", day = null] = line.split(" @ ");
    const [start = "", type, end = ""] = said.split(" ");
    const event_time = mark ?? day;
    const ends = { subject_entity: "person:ann", key: "food", value_entity: "food:rice" };
    if (type) facts.relations.push({ from_entity: start, type, to_entity: end, event_time });
    else facts.preferences.push({ ...ends, stance: start, event_time });
    for (const id of type ? [start, end] : ["person:ann", "food:rice"]) {
      const [kind, name] = id.split(":");
      facts.entities.push({ type: kind, name, aliases: name === "ann" ? aliases : [] });
    }
  }
  return facts as never;
}

/** Write the facts of a text without a source or with the date of the mark, or delete or end its first fact. */
async function byHand(graph: SelfGraph, what: string, text: string[], mark: string): Promise<void> {
  const [start = "", type, end = ""] = text[0]!.split(" @ ")[0]!.split(" ");
  if (what === "hand") await graph.insert.facts(stated(text));
  else if (what === "dated") await graph.insert.facts(stated(text, mark), { source_id: "dated" });
  else if (type) await graph.relations[what as "end" | "delete"](relationId(start, type, end));
  else await graph.preferences.delete(preferenceId("person:ann", start as never, "food", "food:rice"));
}

/** The current facts, their source counts, and the aliases, and how many versions of relations are stored. */
async function factsOf(graph: SelfGraph): Promise<[unknown, number]> {
  const relations = (await graph.relations.list()).items.map((r) => [r.id, r.source_count]);
  const ann = await graph.store.getNode(graph.namespace, "Entity", "person:ann");
  const aliases = [[...((ann?.aliases as string[]) ?? [])].sort(), ann?.source_aliases_json ?? null];
  const preferences = (await graph.preferences.list("person:ann")).items.map((p) => p.id).sort();
  const counts = await graph.store.countEdgeVersionsInNs(graph.namespace);
  const versions = counts.filter(([from, to]) => from === to).reduce((sum, row) => sum + Number(row.at(-1)), 0);
  return [[relations.sort(), preferences, aliases], versions];
}

/** Run one step, and tell whether it can run. */
async function take(graph: SelfGraph, step: string, late: boolean, empty: boolean): Promise<boolean> {
  const [source = "", what = "", later] = step.split(" ");
  if (step.startsWith("build")) {
    if (late) await finish(graph, step === "build1" ? 1 : null);
  } else if (what === "retire" || what === "erase") {
    if ((await graph.sources.get(source)) === null) return false;
    await graph.sources[what](source);
  } else {
    const facts = empty ? {} : late && later ? "later" : null;
    await graph.insert.text(`text ${what}`, { source_id: source, facts, replace_source: true });
  }
  return true;
}

/**
 * Run the steps with or without facts "later" and list the current facts, or null when a step cannot run.
 *
 * A late run adds the saves whose text was replaced, retired, or erased while it waited, and so never had facts.
 */
async function play(name: string, steps: string[], late: boolean, lost = new Set<number>()): Promise<unknown> {
  const { texts, supersede } = CASES[name]!;
  const options = supersede ? { schema: ONE_CITY, contradiction: "supersede" as const } : {};
  const extract = async (document: { text: string }) => stated(texts[document.text.split(" ").at(-1)!]!);
  const saves = new Map<string, [string, ...number[]]>();
  const graph = new SelfGraph(new SQLiteStore(":memory:"), { extractor: { extract }, ...options });
  try {
    let mark = new Date().toISOString();
    for (const [i, step] of steps.entries()) {
      const [what = "", name = ""] = step.split(" ");
      const [before = "", ...earlier] = saves.get(what) ?? [];
      if (name !== before && late && (await graph.insert.waiting()).some((row) => row.source_id === what)) {
        for (const save of earlier) lost.add(save);
      }
      saves.set(what, name === before ? [name, ...earlier, i] : [name, i]);
      if (step === "mark") {
        await new Promise((resolve) => setTimeout(resolve, 2));
        mark = new Date().toISOString();
        await new Promise((resolve) => setTimeout(resolve, 2));
      } else if (["hand", "dated", "delete", "end"].includes(what)) await byHand(graph, what, texts[name]!, mark);
      else if (!(await take(graph, step, late, !late && lost.has(i)))) return null;
    }
    const last = (await graph.insert.waiting()).slice(-1).map((row) => row.source_version);
    const saved = await Promise.all(last.map((id) => graph.store.getNode(graph.namespace, "SourceVersion", id)));
    await finish(graph, null);
    const found = await factsOf(graph);
    const rows = saved.map((row) => [row!.id as string, row!] as [string, typeof row & object]);
    await graph.store.upsertNodes(graph.namespace, "SourceVersion", rows);
    await finish(graph, null);
    expect(await factsOf(graph), `stopped at its end and repeated, ${name}: ${steps.join(" > ")}`).toEqual(found);
    return found[0];
  } finally {
    await graph.close();
  }
}

/** The last text of each source, in the order they were said, for steps where a withdrawn text left its date. */
function standing(steps: string[]): string[] {
  const said = new Map<string, string>();
  for (const [source = "", what] of steps.map((step) => step.split(" "))) {
    if (!what || said.get(source) === what) continue;
    said.delete(source);
    if (what !== "retire" && what !== "erase") said.set(source, what);
  }
  return [...said].map(([source, text]) => `${source} ${text}`);
}

it.skipIf(!SQLITE)(
  "random orders and known ones give the facts of normal inserts",
  async () => {
    let seed = 7;
    const pick = <T>(from: readonly T[]): T => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return from[Math.floor((seed / 2147483648) * from.length)]!;
    };
    const differs = async (name: string, steps: string[]): Promise<boolean | null> => {
      const lost = new Set<number>();
      const late = await play(name, steps, true, lost);
      const normal = await play(name, steps, false, lost);
      if (normal === null) return null;
      if (deepEqual(late, normal)) return false;
      return steps.includes("mark") || !deepEqual(late, await play(name, standing(steps), false));
    };
    const texts = ["A later", "A", "B later", "B", "retire", "erase"];
    const moves = [...["x", "y", "z"].flatMap((s) => texts.map((what) => `${s} ${what}`)), "build", "build1"];
    const wrong: string[] = [];
    for (const [name, { steps }] of Object.entries(CASES)) {
      for (const row of steps) if ((await differs(name, row.split(" > "))) !== false) wrong.push(`${name}: ${row}`);
    }
    for (const name of ["shared", "shared, supersede", "shared, one dated", "aliases", "stance"]) {
      for (let checked = 0; checked < 40; ) {
        const steps = Array.from({ length: pick([3, 4, 5, 6, 7]) }, () => pick(moves));
        const found = steps.some((step) => step.endsWith("later")) ? await differs(name, steps) : null;
        if (found !== null) checked++;
        if (found) wrong.push(`${name}: ${steps.join(" > ")}`);
      }
    }
    expect(wrong).toEqual([]);
  },
  60_000,
);
