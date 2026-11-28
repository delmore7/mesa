#!/usr/bin/env node
/**
 * Contract/license CLI gate: `modu contract --json` handshake and `modu license verify` must work
 * from the source CLI and the repo dispatcher, using the contracts implementation.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "mesa-cli-"));
const projectDir = path.join(tmp, "project");
mkdirSync(path.join(projectDir, ".modu"), { recursive: true });
const licenseFile = path.join(tmp, "demo.license");
const badFile = path.join(tmp, "bad.license");
const menuGood = path.join(tmp, "menus.json");
const menuBad = path.join(tmp, "menus-bad.json");
const dsGood = path.join(tmp, "datasource.json");
const dsBad = path.join(tmp, "datasource-bad.json");
const modelGood = path.join(tmp, "models.json");
const modelBad = path.join(tmp, "models-bad.json");
const specGood = path.join(tmp, "spec.json");
const specBad = path.join(tmp, "spec-bad.json");
const reqGood = path.join(tmp, "requirement.json");
const reqBad = path.join(tmp, "requirement-bad.json");
const logicGood = path.join(tmp, "logic.json");
const logicBad = path.join(tmp, "logic-bad.json");
const proposalGood = path.join(tmp, "changeset.json");
const proposalBad = path.join(tmp, "changeset-bad.json");

function run(entry, args) {
  return spawnSync(process.execPath, ["--no-warnings", path.join(root, entry), ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

try {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPublic = Buffer.from(publicKey.export({ format: "der", type: "spki" }))
    .subarray(-32)
    .toString("base64");
  const payload = JSON.stringify({
    customer: "cli-conformance",
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    limits: { projects: 3, plugins: ["approvals"] },
  });
  const signature = sign(null, Buffer.from(payload), privateKey).toString("base64");
  writeFileSync(licenseFile, `${Buffer.from(payload).toString("base64")}.${signature}`);
  writeFileSync(badFile, "not-a-license");
  writeFileSync(menuGood, JSON.stringify([{ id: "home", label: "首页", kind: "group" }]));
  writeFileSync(menuBad, JSON.stringify([{ id: "home", kind: "group" }]));
  writeFileSync(dsGood, JSON.stringify({ id: "demo-pg", kind: "postgrest", label: "Demo", baseUrl: "http://127.0.0.1:3000" }));
  writeFileSync(dsBad, JSON.stringify({ id: "pglite", kind: "pglite", label: "内置" }));
  writeFileSync(
    modelGood,
    JSON.stringify({ version: 1, models: [{ version: 1, id: "task", table: "task", title: "任务", columns: [{ name: "title", type: "string" }] }] }),
  );
  writeFileSync(
    modelBad,
    JSON.stringify({ version: 1, models: [{ version: 2, id: "task", table: "task", title: "任务", columns: [{ name: "title", type: "string" }] }] }),
  );
  writeFileSync(specGood, readFileSync(path.join(root, "examples/pm/.modu/specs/task-board.json"), "utf8"));
  writeFileSync(specBad, JSON.stringify({}));
  writeFileSync(reqGood, JSON.stringify({ id: "req-drawer-focus", title: "Drawer focus", problem: "focus is lost", proposal: "restore focus on close", priority: "P1" }));
  writeFileSync(reqBad, JSON.stringify({ title: "" }));
  writeFileSync(logicGood, JSON.stringify({ rules: [], machines: [], commands: [], integrations: [] }));
  writeFileSync(logicBad, JSON.stringify({ rules: "nope" }));
  writeFileSync(
    proposalGood,
    JSON.stringify({
      version: 1,
      id: "cs-20261128-01",
      title: "Demo page",
      author: { kind: "agent", id: "gate" },
      createdAt: new Date().toISOString(),
      status: "submitted",
      items: [
        {
          kind: "page",
          target: ".modu/specs/demo.json",
          beforeHash: null,
          after: { version: 2, id: "demo", root: "root", elements: { root: { type: "Stack" } } },
        },
      ],
    }),
  );
  writeFileSync(proposalBad, JSON.stringify({}));

  const contract = run("modu-server/src/cli.ts", ["contract", "--json"]);
  assert.equal(contract.status, 0, contract.stderr);
  const info = JSON.parse(contract.stdout);
  assert.equal(info.package, "@modu/contracts");
  assert.equal(info.subpaths.includes("license"), true);
  const pkgVersion = JSON.parse(readFileSync(path.join(root, "packages/contracts/package.json"), "utf8")).version;
  assert.equal(info.version, pkgVersion, "contract version must match package version");

  const valid = run("modu-server/src/cli.ts", [
    "license",
    "verify",
    licenseFile,
    "--public-key",
    rawPublic,
    "--json",
  ]);
  assert.equal(valid.status, 0, valid.stderr);
  const validJson = JSON.parse(valid.stdout);
  assert.equal(validJson.ok, true);
  assert.equal(validJson.customer, "cli-conformance");
  assert.equal(validJson.limits.projects, 3);
  assert.deepEqual(validJson.limits.plugins, ["approvals"]);

  const invalid = run("modu-server/src/cli.ts", [
    "license",
    "verify",
    badFile,
    "--public-key",
    rawPublic,
    "--json",
  ]);
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).ok, false);

  const viaDispatcher = run("scripts/modu.mjs", ["contract", "--json"]);
  assert.equal(viaDispatcher.status, 0, viaDispatcher.stderr);
  assert.equal(JSON.parse(viaDispatcher.stdout).package, "@modu/contracts");

  const catalog = run("modu-server/src/cli.ts", ["catalog", "--json"]);
  assert.equal(catalog.status, 0, catalog.stderr);
  const catalogJson = JSON.parse(catalog.stdout);
  assert.equal(catalogJson.ok, true);
  assert.equal(catalogJson.catalog.materials.length > 0, true);
  const catalogViaDispatcher = run("scripts/modu.mjs", ["catalog", "--json"]);
  assert.equal(catalogViaDispatcher.status, 0, catalogViaDispatcher.stderr);
  assert.equal(JSON.parse(catalogViaDispatcher.stdout).catalog.materials.length > 0, true);

  for (const [kind, good, bad] of [
    ["menu", menuGood, menuBad],
    ["datasource", dsGood, dsBad],
    ["model", modelGood, modelBad],
  ]) {
    const goodResult = run("modu-server/src/cli.ts", ["validate", "--kind", kind, good, "--json"]);
    assert.equal(goodResult.status, 0, `${kind} valid rejected: ${goodResult.stderr || goodResult.stdout}`);
    assert.equal(JSON.parse(goodResult.stdout).ok, true);
    const badResult = run("modu-server/src/cli.ts", ["validate", "--kind", kind, bad, "--json"]);
    assert.equal(badResult.status, 1, `${kind} invalid accepted`);
    assert.equal(JSON.parse(badResult.stdout).ok, false);
  }

  const menuWrite = run("modu-server/src/cli.ts", ["menu", "replace", "--project", projectDir, "--file", menuGood, "--json"]);
  assert.equal(menuWrite.status, 0, menuWrite.stderr);
  const writtenMenus = JSON.parse(readFileSync(path.join(projectDir, ".modu", "menus.json"), "utf8"));
  assert.equal(writtenMenus.length, 1);
  const menuBadWrite = run("modu-server/src/cli.ts", ["menu", "replace", "--project", projectDir, "--file", menuBad, "--json"]);
  assert.equal(menuBadWrite.status, 1);
  assert.equal(JSON.parse(readFileSync(path.join(projectDir, ".modu", "menus.json"), "utf8")).length, 1, "invalid menu must not overwrite");

  const dsWrite = run("modu-server/src/cli.ts", ["datasource", "upsert", "--project", projectDir, "--file", dsGood, "--json"]);
  assert.equal(dsWrite.status, 0, dsWrite.stderr);
  const writtenDs = JSON.parse(readFileSync(path.join(projectDir, ".modu", "datasources.json"), "utf8"));
  assert.equal(writtenDs.length, 1);
  assert.equal(writtenDs[0].id, "demo-pg");
  const dsBadWrite = run("modu-server/src/cli.ts", ["datasource", "upsert", "--project", projectDir, "--file", dsBad, "--json"]);
  assert.equal(dsBadWrite.status, 1);
  assert.equal(JSON.parse(readFileSync(path.join(projectDir, ".modu", "datasources.json"), "utf8")).length, 1, "invalid datasource must not overwrite");

  const specWrite = run("modu-server/src/cli.ts", ["spec", "apply", "--project", projectDir, "--file", specGood, "--json"]);
  assert.equal(specWrite.status, 0, specWrite.stderr);
  const writtenSpec = JSON.parse(readFileSync(path.join(projectDir, ".modu", "specs", "task-board.json"), "utf8"));
  assert.equal(writtenSpec.id, "task-board");
  const specBadWrite = run("modu-server/src/cli.ts", ["spec", "apply", "--project", projectDir, "--file", specBad, "--json"]);
  assert.equal(specBadWrite.status, 1);
  const specList = run("modu-server/src/cli.ts", ["spec", "list", "--project", projectDir, "--json"]);
  assert.equal(specList.status, 0, specList.stderr);
  assert.equal(JSON.parse(specList.stdout).specs.some((item) => item.id === "task-board"), true);
  const specGet = run("modu-server/src/cli.ts", ["spec", "get", "task-board", "--project", projectDir, "--json"]);
  assert.equal(specGet.status, 0, specGet.stderr);
  assert.equal(JSON.parse(specGet.stdout).spec.id, "task-board");
  const specMissing = run("modu-server/src/cli.ts", ["spec", "get", "missing", "--project", projectDir, "--json"]);
  assert.equal(specMissing.status, 1);
  const resources = run("modu-server/src/cli.ts", ["resource", "list", "--project", projectDir, "--json"]);
  assert.equal(resources.status, 0, resources.stderr);
  assert.equal(JSON.parse(resources.stdout).resources.some((item) => item.resource === "modu_iam.user"), true);
  const describe = run("modu-server/src/cli.ts", ["resource", "describe", "modu_iam.user", "--project", projectDir, "--json"]);
  assert.equal(describe.status, 0, describe.stderr);
  assert.equal(JSON.parse(describe.stdout).resource.table, "user");

  const reqWrite = run("modu-server/src/cli.ts", ["requirement", "submit", "--project", projectDir, "--file", reqGood, "--json"]);
  assert.equal(reqWrite.status, 0, reqWrite.stderr);
  const requirement = JSON.parse(readFileSync(path.join(projectDir, ".modu", "proposals", "requirements", "req-drawer-focus.json"), "utf8"));
  assert.equal(requirement.status, "proposed");
  assert.equal(readFileSync(path.join(projectDir, ".modu", "audit", "cli.jsonl"), "utf8").includes("requirement_submit"), true);
  const reqDuplicate = run("modu-server/src/cli.ts", ["requirement", "submit", "--project", projectDir, "--file", reqGood, "--json"]);
  assert.equal(reqDuplicate.status, 1);
  const reqBadWrite = run("modu-server/src/cli.ts", ["requirement", "submit", "--project", projectDir, "--file", reqBad, "--json"]);
  assert.equal(reqBadWrite.status, 1);

  const exampleModu = path.join(root, "examples/water-quality/.modu");
  for (const name of ["rules.json", "commands.json", "machines.json", "integrations.json"]) {
    const source = path.join(exampleModu, name);
    if (existsSync(source)) copyFileSync(source, path.join(projectDir, ".modu", name));
  }
  const logicApply = run("modu-server/src/cli.ts", [
    "logic",
    "apply",
    "--project",
    projectDir,
    "--kind",
    "rules",
    "--file",
    path.join(exampleModu, "rules.json"),
    "--json",
  ]);
  assert.equal(logicApply.status, 0, logicApply.stderr);
  assert.equal(Array.isArray(JSON.parse(readFileSync(path.join(projectDir, ".modu", "rules.json"), "utf8"))), true);
  const logicBadKind = run("modu-server/src/cli.ts", ["logic", "apply", "--project", projectDir, "--kind", "bogus", "--file", path.join(exampleModu, "rules.json"), "--json"]);
  assert.equal(logicBadKind.status, 2);

  const logicValidate = run("modu-server/src/cli.ts", ["validate", "--kind", "logic", logicGood, "--json"]);
  assert.equal(logicValidate.status, 0, logicValidate.stderr);
  assert.equal(JSON.parse(logicValidate.stdout).ok, true);
  const logicValidateBad = run("modu-server/src/cli.ts", ["validate", "--kind", "logic", logicBad, "--json"]);
  assert.equal(logicValidateBad.status, 1);

  const proposal = run("modu-server/src/cli.ts", ["proposal", "submit", "--project", projectDir, "--file", proposalGood, "--json"]);
  assert.equal(proposal.status, 0, proposal.stderr);
  assert.equal(JSON.parse(proposal.stdout).id, "cs-20261128-01");
  assert.equal(existsSync(path.join(projectDir, ".modu", "proposals", "changes", "cs-20261128-01.json")), true);
  assert.equal(readFileSync(path.join(projectDir, ".modu", "audit", "admin.jsonl"), "utf8").includes("proposal.submit"), true);
  const proposalDuplicate = run("modu-server/src/cli.ts", ["proposal", "submit", "--project", projectDir, "--file", proposalGood, "--json"]);
  assert.equal(proposalDuplicate.status, 1);
  const proposalBadWrite = run("modu-server/src/cli.ts", ["proposal", "submit", "--project", projectDir, "--file", proposalBad, "--json"]);
  assert.equal(proposalBadWrite.status, 1);

  const buildDist = path.join(tmp, "workbench-dist");
  mkdirSync(buildDist, { recursive: true });
  writeFileSync(path.join(buildDist, "index.html"), "<!doctype html><html><head><title>old</title></head><body></body></html>\n");
  const buildProject = path.join(tmp, "build-project");
  mkdirSync(path.join(buildProject, ".modu", "specs"), { recursive: true });
  writeFileSync(path.join(buildProject, ".modu", "project.json"), JSON.stringify({ id: "build-test", title: "构建测试" }));
  copyFileSync(path.join(root, "examples/pm/.modu/specs/task-board.json"), path.join(buildProject, ".modu", "specs", "task-board.json"));
  const buildOut = path.join(tmp, "release");
  const build = run("modu-server/src/cli.ts", ["build", "--project", buildProject, "--dist", buildDist, "--out", buildOut, "--json"]);
  assert.equal(build.status, 0, build.stderr);
  assert.equal(existsSync(path.join(buildOut, "dist", "index.html")), true);
  assert.equal(readFileSync(path.join(buildOut, "dist", "index.html"), "utf8").includes("__MODU_RELEASE__"), true);
  assert.equal(JSON.parse(readFileSync(path.join(buildOut, "release.json"), "utf8")).counts.pages, 1);
  const badBuildProject = path.join(tmp, "bad-build-project");
  mkdirSync(path.join(badBuildProject, ".modu", "specs"), { recursive: true });
  writeFileSync(path.join(badBuildProject, ".modu", "project.json"), JSON.stringify({ id: "bad-build", title: "坏包" }));
  writeFileSync(path.join(badBuildProject, ".modu", "specs", "bad.json"), "{}");
  const badBuild = run("modu-server/src/cli.ts", ["build", "--project", badBuildProject, "--dist", buildDist, "--out", path.join(tmp, "bad-release"), "--json"]);
  assert.equal(badBuild.status, 1);

  console.log("✓ contract/license/validate/write CLI: contract --json, license verify, --kind (menu/datasource/model/logic), menu replace, datasource upsert, spec apply/list/get, resource list/describe, requirement submit, logic apply, proposal submit, build, catalog --json, dispatcher forwarding");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
