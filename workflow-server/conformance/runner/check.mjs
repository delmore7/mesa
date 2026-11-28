import { loadConformance, semanticProblems } from "./load.mjs";

const { suites, fixtures, problems } = await loadConformance();
const issues = [...problems, ...semanticProblems(suites)];

if (issues.length > 0) {
  console.error("conformance check: failed");
  for (const issue of issues) console.error(`  - ${issue}`);
  process.exit(1);
}

const scenarios = suites.reduce(
  (total, suite) => total + suite.data.scenarios.length,
  0,
);
console.log(
  `conformance check: ok (${scenarios} scenarios in ${suites.length} suites, ` +
    `${fixtures.size} fixture set(s))`,
);
