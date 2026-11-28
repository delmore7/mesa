import { readFile, readdir } from "node:fs/promises";
import Ajv2020 from "ajv/dist/2020.js";
import YAML from "yaml";

const conformanceDir = new URL("../", import.meta.url);
const schemaFile = new URL("schema/scenario.schema.json", conformanceDir);
const scenariosDir = new URL("scenarios/", conformanceDir);
const fixturesDir = new URL("fixtures/", conformanceDir);

export async function loadConformance({ suites = [] } = {}) {
  const schema = JSON.parse(await readFile(schemaFile, "utf8"));
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);

  const fixtures = await loadFixtures();
  const files = (await readdir(scenariosDir))
    .filter((name) => name.endsWith(".yaml") || name.endsWith(".yml"))
    .sort();

  const loaded = [];
  const problems = [];
  for (const file of files) {
    const text = await readFile(new URL(file, scenariosDir), "utf8");
    let data;
    try {
      data = YAML.parse(text, { merge: true });
    } catch (error) {
      problems.push(`${file}: ${error.message}`);
      continue;
    }
    if (!validate(data)) {
      for (const issue of validate.errors ?? []) {
        problems.push(`${file}${issue.instancePath}: ${issue.message}`);
      }
      continue;
    }
    if (suites.length > 0 && !suites.includes(data.suite)) continue;
    const fixtureName = data.fixtures ?? "default";
    const fixture = fixtures.get(fixtureName);
    if (!fixture) {
      problems.push(`${file}: unknown fixtures "${fixtureName}"`);
      continue;
    }
    loaded.push({ file, data, fixture });
  }

  return { schema, fixtures, suites: loaded, problems };
}

async function loadFixtures() {
  const files = (await readdir(fixturesDir))
    .filter((name) => name.endsWith(".json"))
    .sort();
  const fixtures = new Map();
  for (const file of files) {
    const fixture = JSON.parse(
      await readFile(new URL(file, fixturesDir), "utf8"),
    );
    if (typeof fixture.name !== "string" || !Array.isArray(fixture.people)) {
      throw new Error(`fixture ${file} must declare name and people[]`);
    }
    fixtures.set(fixture.name, fixture);
  }
  return fixtures;
}

export function semanticProblems(suites) {
  const problems = [];
  const ids = new Set();
  for (const { file, data, fixture } of suites) {
    const people = new Set(fixture.people.map((person) => person.id));
    for (const scenario of data.scenarios) {
      if (ids.has(scenario.id)) {
        problems.push(`${file}: duplicate scenario id "${scenario.id}"`);
      }
      ids.add(scenario.id);

      const stepIds = new Set();
      for (const step of scenario.steps ?? []) {
        if (stepIds.has(step.id)) {
          problems.push(
            `${file} ${scenario.id}: duplicate step id "${step.id}"`,
          );
        }
        stepIds.add(step.id);
        if (step.action === "view") {
          if (!step.view) {
            problems.push(
              `${file} ${scenario.id} ${step.id}: view step requires "view"`,
            );
          }
        } else if (!step.actor) {
          problems.push(
            `${file} ${scenario.id} ${step.id}: ${step.action} requires "actor"`,
          );
        }
        if (step.action === "transfer" && !step.to) {
          problems.push(
            `${file} ${scenario.id} ${step.id}: transfer requires "to"`,
          );
        }
        if (step.action === "add-signatory" && !step.add) {
          problems.push(
            `${file} ${scenario.id} ${step.id}: add-signatory requires "add"`,
          );
        }
        if (step.action === "remove-signatory" && !step.remove) {
          problems.push(
            `${file} ${scenario.id} ${step.id}: remove-signatory requires "remove"`,
          );
        }
        if (step.actor && !people.has(step.actor)) {
          problems.push(
            `${file} ${scenario.id} ${step.id}: unknown actor "${step.actor}"`,
          );
        }
        for (const person of [step.to, step.add, step.remove]) {
          if (person && !people.has(person)) {
            problems.push(
              `${file} ${scenario.id} ${step.id}: unknown fixture person "${person}"`,
            );
          }
        }
      }
      if (!people.has(scenario.start.actor)) {
        problems.push(
          `${file} ${scenario.id}: unknown start actor "${scenario.start.actor}"`,
        );
      }
      for (const actor of Object.keys(scenario.expect?.views ?? {})) {
        if (!people.has(actor)) {
          problems.push(
            `${file} ${scenario.id}: unknown view actor "${actor}"`,
          );
        }
      }
    }
  }
  return problems;
}
