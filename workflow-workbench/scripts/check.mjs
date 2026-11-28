import { readFile, readdir } from "node:fs/promises";

const required = ["LICENSE", "README.md", "CONTRIBUTING.md", "DCO"];
for (const file of required) {
  await readFile(new URL(`../${file}`, import.meta.url));
}

const allowed = new Set(["Apache-2.0", "proprietary"]);
const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url)));
if (!allowed.has(pkg.license)) {
  throw new Error(`unexpected root license: ${pkg.license}`);
}

const dirs = await readdir(new URL("../", import.meta.url), { withFileTypes: true });
const unexpected = dirs.filter((d) => d.isDirectory() && d.name === "workflow-studio");
if (unexpected.length) {
  throw new Error("closed-source studio must not live in the open workbench repository");
}

console.log("workbench hygiene: ok");
