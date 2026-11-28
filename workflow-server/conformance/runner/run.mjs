import { mkdir, writeFile } from "node:fs/promises";
import { loadConformance } from "./load.mjs";
import {
  deepEqual,
  normalizeError,
  normalizeRun,
  stableStringify,
} from "./normalize.mjs";
import { createOracleAdapter } from "./oracle.mjs";
import { createContractAdapter } from "./contract.mjs";

const VIEWS = ["todo", "done", "cc", "mine"];

const args = parseArgs(process.argv.slice(2));
const conformanceDir = new URL("../", import.meta.url);
const observationsDir = new URL(
  `${args.out ?? `observations/${args.adapter}`}/`,
  conformanceDir,
);

const { suites, problems } = await loadConformance({ suites: args.suites });
if (problems.length > 0) {
  console.error("scenario loading failed:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(2);
}
if (suites.length === 0) {
  console.error("no scenario suites matched");
  process.exit(2);
}

const adapter = args.adapter === "oracle"
  ? createOracleAdapter({ baseUrl: args.baseUrl })
  : args.adapter === "contract"
  ? createContractAdapter({ baseUrl: args.baseUrl })
  : null;
if (!adapter) {
  console.error(`unknown adapter "${args.adapter}" (supported: oracle, contract)`);
  process.exit(2);
}

const startedAt = new Date().toISOString();
const summaries = [];
const deviationReports = [];
let checkCount = 0;
let deviationCount = 0;
let harnessErrors = 0;

for (const { data: suite, fixture } of suites) {
  for (const scenario of suite.scenarios) {
    if (
      args.scenarios.length > 0 && !args.scenarios.includes(scenario.id)
    ) continue;
    const result = await runScenario({
      suite,
      fixture,
      scenario,
      reset: args.reset,
    });
    summaries.push(result.summary);
    if (result.deviations.length > 0) {
      deviationReports.push({
        suite: suite.suite,
        id: scenario.id,
        title: scenario.title,
        deviations: result.deviations,
      });
    }
    checkCount += result.summary.checks;
    deviationCount += result.summary.deviations;
    harnessErrors += result.summary.harnessErrors;

    if (result.summary.harnessErrors > 0) {
      console.log(
        `ERROR ${suite.suite}/${scenario.id} (${result.summary.harnessErrors} harness error(s))`,
      );
    } else if (result.summary.deviations > 0) {
      console.log(
        `DIFF  ${suite.suite}/${scenario.id} (${result.summary.deviations} deviation(s))`,
      );
    } else {
      console.log(`PASS  ${suite.suite}/${scenario.id}`);
    }
    for (const deviation of result.deviations) {
      console.log(
        `      - ${deviation.scope} ${deviation.path}: expected ${
          stableStringify(deviation.expected)
        }, got ${stableStringify(deviation.actual)}`,
      );
    }
    for (const error of result.errors) {
      console.log(`      ! ${error}`);
    }
  }
}

const finishedAt = new Date().toISOString();
const summary = {
  schemaVersion: "1.0",
  adapter: adapter.name,
  baseUrl: args.baseUrl,
  startedAt,
  finishedAt,
  totals: {
    scenarios: summaries.length,
    passed: summaries.filter((entry) =>
      entry.deviations === 0 && entry.harnessErrors === 0
    ).length,
    withDeviations: summaries.filter((entry) => entry.deviations > 0).length,
    checks: checkCount,
    deviations: deviationCount,
    harnessErrors,
  },
  scenarios: summaries,
};

await mkdir(observationsDir, { recursive: true });
await writeFile(
  new URL("summary.json", observationsDir),
  `${JSON.stringify(summary, null, 2)}\n`,
);
await writeFile(
  new URL("deviations.md", observationsDir),
  renderDeviations(summary, deviationReports),
);

console.log("");
console.log(
  `${summary.totals.scenarios} scenarios, ${summary.totals.checks} checks, ` +
    `${summary.totals.deviations} deviation(s), ` +
    `${summary.totals.harnessErrors} harness error(s)`,
);
console.log(`observations: ${observationsDir.pathname}`);

if (harnessErrors > 0) process.exit(2);
if (args.strict && deviationCount > 0) process.exit(1);

async function runScenario({ suite, fixture, scenario, reset }) {
  const errors = [];
  const checks = [];
  const steps = [];
  let instanceId = null;
  let currentRun = null;

  if (reset) {
    try {
      await adapter.reset();
    } catch (error) {
      errors.push(error.message);
      return await finish({ scenario, suite, steps, checks, errors, instanceId });
    }
  }
  try {
    await adapter.ensureFixtures(fixture.people);
  } catch (error) {
    errors.push(error.message);
    return await finish({ scenario, suite, steps, checks, errors, instanceId });
  }

  const started = await adapter.start(
    scenario.definition,
    scenario.start.data,
  );
  instanceId = started.instanceId;
  currentRun = started.run;

  const startObservation = {
    action: "start",
    actor: scenario.start.actor,
    httpStatus: started.httpStatus,
    error: started.error?.code ?? null,
    errorMessage: started.error?.message ?? null,
    state: stateOf(started.run),
    timelineActions: normalizeRun(started.run)?.timelineActions ?? null,
    data: started.run?.state?.data ?? null,
  };
  checks.push(
    ...checkExpectation("start", scenario.start.expect, startObservation, null),
  );

  for (const step of scenario.steps ?? []) {
    if (step.action === "view") {
      const result = await adapter.view(step.actor, step.view, instanceId);
      const observation = {
        id: step.id,
        action: "view",
        actor: step.actor,
        view: step.view,
        included: result.included,
        httpStatus: result.httpStatus,
        error: result.error?.code ?? null,
        errorMessage: result.error?.message ?? null,
      };
      steps.push(observation);
      if (result.error) errors.push(`${step.id}: ${result.error.message}`);
      checks.push(...checkExpectation(step.id, step.expect, observation, null));
      continue;
    }

    if (step.action === "start") {
      const result = await adapter.start(
        scenario.definition,
        step.data ?? scenario.start.data,
      );
      const observation = {
        id: step.id,
        action: "start",
        actor: step.actor,
        httpStatus: result.httpStatus,
        error: result.error?.code ?? null,
        errorMessage: result.error?.message ?? null,
        startedInstanceId: result.instanceId,
      };
      steps.push(observation);
      checks.push(...checkExpectation(step.id, step.expect, observation, null));
      continue;
    }

    if (!instanceId) {
      steps.push({
        id: step.id,
        action: step.action,
        actor: step.actor,
        skipped: "no instance was created",
      });
      continue;
    }

    const result = await adapter.act(instanceId, step, currentRun);
    if (result.run) currentRun = result.run;
    const normalized = normalizeRun(result.run);
    const observation = {
      id: step.id,
      action: step.action,
      actor: step.actor,
      node: result.node,
      httpStatus: result.httpStatus,
      error: result.error?.code ?? null,
      errorMessage: result.error?.message ?? null,
      state: stateOf(result.run),
      timelineActions: normalized?.timelineActions ?? null,
      data: result.run?.state?.data ?? null,
    };
    steps.push(observation);
    checks.push(...checkExpectation(step.id, step.expect, observation, null));
  }

  let final = null;
  if (instanceId) {
    const observed = await adapter.observe(instanceId);
    if (!observed.run) {
      errors.push(
        `final observe failed (${observed.httpStatus}): ${
          observed.error?.message ?? "no run"
        }`,
      );
    }
    final = normalizeRun(observed.run);
    if (final) final.views = await collectViews(scenario, instanceId, errors);
  }

  checks.push(
    ...checkExpectation(
      "final",
      scenario.expect,
      final
        ? {
          state: {
            status: final.status,
            currentNodeId: final.currentNodeId,
          },
          timelineActions: final.timelineActions,
          data: final.data,
        }
        : null,
      final?.views ?? null,
    ),
  );
  return await finish({
    scenario,
    suite,
    steps,
    checks,
    errors,
    instanceId,
    start: startObservation,
    final,
  });
}

async function finish({
  scenario,
  suite,
  steps,
  checks,
  errors,
  instanceId,
  start,
  final,
}) {
  const deviations = checks.filter((check) => !check.ok);
  const summary = {
    id: scenario.id,
    title: scenario.title,
    suite: suite.suite,
    checks: checks.length,
    deviations: deviations.length,
    harnessErrors: errors.length,
    instanceId,
  };
  const observation = {
    schemaVersion: "1.0",
    adapter: adapter.name,
    suite: suite.suite,
    scenarioId: scenario.id,
    title: scenario.title,
    generatedAt: new Date().toISOString(),
    trace: { instanceId },
    start: start ?? null,
    steps,
    final,
    checks,
    summary,
    errors,
  };
  const dir = new URL(`${suite.suite}/`, observationsDir);
  const file = new URL(`${scenario.id}.json`, dir);
  await mkdir(dir, { recursive: true });
  await writeFile(file, `${JSON.stringify(observation, null, 2)}\n`);
  return { summary, deviations, errors, observation };
}

async function collectViews(scenario, instanceId, errors) {
  const actors = Object.keys(scenario.expect?.views ?? {});
  if (actors.length === 0) return {};
  const views = {};
  for (const actor of actors) {
    views[actor] = {};
    for (const view of VIEWS) {
      const result = await adapter.view(actor, view, instanceId);
      if (result.error) {
        errors.push(
          `view ${actor}/${view}: ${result.error.message}`,
        );
      }
      views[actor][view] = result.included;
    }
  }
  return views;
}

function stateOf(run) {
  const normalized = normalizeRun(run);
  if (!normalized) return null;
  return {
    status: normalized.status,
    currentNodeId: normalized.currentNodeId,
  };
}

function checkExpectation(scope, expectation, observation, views) {
  if (!expectation) return [];
  const checks = [];
  const add = (path, expected, actual) => {
    checks.push({
      scope,
      path,
      expected,
      actual,
      ok: deepEqual(expected, actual),
    });
  };

  if (Object.hasOwn(expectation, "error")) {
    add("error", expectation.error, observation?.error ?? null);
  }
  if (Object.hasOwn(expectation, "httpStatus")) {
    add("httpStatus", expectation.httpStatus, observation?.httpStatus ?? null);
  }
  if (Object.hasOwn(expectation, "included")) {
    add("included", expectation.included, observation?.included ?? null);
  }
  if (Object.hasOwn(expectation, "status")) {
    add("status", expectation.status, observation?.state?.status ?? null);
  }
  if (Object.hasOwn(expectation, "currentNodeId")) {
    add(
      "currentNodeId",
      expectation.currentNodeId,
      observation?.state?.currentNodeId ?? null,
    );
  }
  if (Object.hasOwn(expectation, "timelineActions")) {
    add(
      "timelineActions",
      expectation.timelineActions,
      observation?.timelineActions ?? null,
    );
  }
  for (const action of expectation.timelineIncludes ?? []) {
    add(
      `timelineIncludes.${action}`,
      true,
      (observation?.timelineActions ?? []).includes(action),
    );
  }
  for (const [field, value] of Object.entries(expectation.data ?? {})) {
    add(`data.${field}`, value, observation?.data?.[field] ?? null);
  }
  for (const [actor, expected] of Object.entries(expectation.views ?? {})) {
    for (const [view, value] of Object.entries(expected)) {
      add(`views.${actor}.${view}`, value, views?.[actor]?.[view] ?? null);
    }
  }
  return checks;
}

function renderDeviations(summary, reports) {
  const lines = [
    "# Conformance deviations",
    "",
    `Adapter: \`${summary.adapter}\`  `,
    `Base URL: ${summary.baseUrl}  `,
    `Generated: ${summary.finishedAt}`,
    "",
  ];
  if (reports.length === 0) {
    lines.push("No deviations.", "");
    return lines.join("\n");
  }
  lines.push(
    `${summary.totals.deviations} deviation(s) across ${reports.length} ` +
      "scenario(s). Each entry is a contract expectation the implementation " +
      "did not meet.",
    "",
  );
  for (const report of reports) {
    lines.push(`## ${report.suite}/${report.id} — ${report.title}`, "");
    for (const deviation of report.deviations) {
      lines.push(
        `- \`${deviation.scope}\` \`${deviation.path}\`: expected ${
          inline(deviation.expected)
        }, got ${inline(deviation.actual)}`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

function inline(value) {
  const text = stableStringify(value);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function parseArgs(argv) {  const parsed = {
    baseUrl:
      process.env.CONTRACT_BASE_URL ??
      process.env.ORACLE_BASE_URL ??
      "http://localhost:18082",
    adapter: "oracle",
    suites: [],
    scenarios: [],
    reset: true,
    strict: false,
    out: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === "--no-reset") {
      parsed.reset = false;
      continue;
    }
    if (raw === "--strict") {
      parsed.strict = true;
      continue;
    }
    if (!raw.startsWith("--")) {
      throw new Error(`unexpected argument "${raw}"`);
    }
    const [key, inline] = raw.slice(2).split("=", 2);
    const value = inline ?? argv[++index];
    switch (key) {
      case "base-url":
        parsed.baseUrl = value;
        break;
      case "adapter":
        parsed.adapter = value;
        break;
      case "suite":
        parsed.suites.push(value);
        break;
      case "scenario":
        parsed.scenarios.push(value);
        break;
      case "out":
        parsed.out = value;
        break;
      default:
        throw new Error(`unknown option "--${key}"`);
    }
  }
  return parsed;
}
