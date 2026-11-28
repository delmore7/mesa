import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { stableStringify } from "./normalize.mjs";

const args = process.argv.slice(2).filter((value) => value !== "--strict");
const strict = process.argv.includes("--strict");
if (args.length !== 2) {
  console.error(
    "usage: node conformance/runner/compare.mjs <base-observations> <head-observations> [--strict]",
  );
  process.exit(2);
}

const baseDir = resolve(args[0]);
const headDir = resolve(args[1]);

const base = await collect(baseDir);
const head = await collect(headDir);
const keys = [...new Set([...base.keys(), ...head.keys()])].sort();

let scenarios = 0;
let differences = 0;

for (const key of keys) {
  const left = base.get(key);
  const right = head.get(key);
  if (!left || !right) {
    differences += 1;
    console.log(`DIFF ${key}`);
    console.log(`  observation ${left ? "missing in head" : "missing in base"}`);
    continue;
  }
  const diffs = compareObservation(left, right);
  if (diffs.length === 0) continue;
  scenarios += 1;
  differences += diffs.length;
  console.log(`DIFF ${key}`);
  for (const diff of diffs) console.log(`  ${diff}`);
}

if (differences === 0) {
  console.log(`compare: identical (${keys.length} observations)`);
} else {
  console.log(
    `compare: ${differences} difference(s) across ${scenarios} observation(s)`,
  );
}
if (strict && differences > 0) process.exit(1);

async function collect(dir) {
  const observations = new Map();
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    throw new Error(`cannot read ${dir}: ${error.message}`);
  }
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      for (const [key, value] of await collect(path)) {
        observations.set(key, value);
      }
      continue;
    }
    if (!entry.name.endsWith(".json") || entry.name === "summary.json") {
      continue;
    }
    const relative = path.slice(dir.length + 1);
    observations.set(
      relative.replaceAll("\\", "/"),
      JSON.parse(await readFile(path, "utf8")),
    );
  }
  return observations;
}

function compareObservation(base, head) {
  const diffs = [];
  const add = (path, left, right) => {
    if (stableStringify(left) !== stableStringify(right)) {
      diffs.push(
        `${path}: base=${stableStringify(left)} head=${stableStringify(right)}`,
      );
    }
  };

  add("final.status", base.final?.status ?? null, head.final?.status ?? null);
  add(
    "final.currentNodeId",
    base.final?.currentNodeId ?? null,
    head.final?.currentNodeId ?? null,
  );
  add(
    "final.timelineActions",
    base.final?.timelineActions ?? null,
    head.final?.timelineActions ?? null,
  );

  const baseSteps = new Map((base.steps ?? []).map((step) => [step.id, step]));
  const headSteps = new Map((head.steps ?? []).map((step) => [step.id, step]));
  for (const id of new Set([...baseSteps.keys(), ...headSteps.keys()])) {
    const left = baseSteps.get(id);
    const right = headSteps.get(id);
    if (!left || !right) {
      diffs.push(`step.${id}: ${left ? "missing in head" : "missing in base"}`);
      continue;
    }
    add(`step.${id}.error`, left.error, right.error);
    add(
      `step.${id}.status`,
      left.state?.status ?? null,
      right.state?.status ?? null,
    );
    add(
      `step.${id}.currentNodeId`,
      left.state?.currentNodeId ?? null,
      right.state?.currentNodeId ?? null,
    );
    add(`step.${id}.included`, left.included ?? null, right.included ?? null);
  }

  const baseViews = base.final?.views ?? {};
  const headViews = head.final?.views ?? {};
  for (const actor of new Set([
    ...Object.keys(baseViews),
    ...Object.keys(headViews),
  ])) {
    for (const view of new Set([
      ...Object.keys(baseViews[actor] ?? {}),
      ...Object.keys(headViews[actor] ?? {}),
    ])) {
      add(
        `views.${actor}.${view}`,
        baseViews[actor]?.[view] ?? null,
        headViews[actor]?.[view] ?? null,
      );
    }
  }

  return diffs;
}
