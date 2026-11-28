import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { HttpDirectoryProvider, ProviderError } from "../dist/index.js";

let server;
let baseUrl;
let requests = 0;
let failNext = false;

before(async () => {
  server = createServer((req, res) => {
    requests += 1;
    if (failNext) {
      failNext = false;
      res.writeHead(500).end("boom");
      return;
    }
    const url = new URL(req.url, "http://localhost");
    const json = (body) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/users/u1") {
      return json({ data: { id: "u1", profile: { name: "李尔", email: "li@example.com" }, roles: ["manager"], dept: [{ id: "d1", name: "研发部" }] } });
    }
    if (url.pathname === "/users") {
      return json({ data: [{ id: "u1", profile: { name: "李尔" }, roles: [], dept: [] }] });
    }
    if (url.pathname === "/roles") {
      return json({ data: [{ rid: "r1", code: "manager", name: "主管", type: "system" }] });
    }
    if (url.pathname === "/org-units") {
      return json({ data: [{ oid: "d1", name: "研发部", parentId: null, path: "/company/engineering" }] });
    }
    if (url.pathname === "/org-units/tree") {
      return json({
        data: [{
          oid: "d1",
          name: "研发部",
          parentId: null,
          path: "/company/engineering",
          children: [{ oid: "d2", name: "平台组", parentId: "d1", path: "/company/engineering/platform", children: [] }],
        }],
      });
    }
    res.writeHead(404).end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

function provider() {
  return new HttpDirectoryProvider({
    baseUrl,
    endpoints: { users: "/users", user: "/users/{id}", roles: "/roles", orgUnits: "/org-units" },
    mapping: {
      itemsPath: "data",
      user: {
        id: "id",
        name: "profile.name",
        email: "profile.email",
        roles: "roles",
        orgUnits: "dept",
      },
      role: { id: "rid", code: "code", name: "name", kind: "type" },
      orgUnit: { id: "oid", name: "name", parentId: "parentId", path: "path" },
    },
    cacheTtlMs: 60_000,
  });
}

test("maps users, roles and org units from heterogeneous REST", async () => {
  const http = provider();
  const user = await http.getUser("t1", "u1");
  assert.equal(user.name, "李尔");
  assert.equal(user.email, "li@example.com");
  assert.deepEqual(user.roleCodes, ["manager"]);
  assert.equal(user.orgUnits[0].name, "研发部");

  const roles = await http.listRoles("t1");
  assert.equal(roles[0].kind, "system");

  const units = await http.listOrgUnits("t1");
  assert.equal(units[0].path, "/company/engineering");
});

test("caches identical requests", async () => {
  const http = provider();
  const before = requests;
  await http.listRoles("t1");
  await http.listRoles("t1");
  assert.equal(requests, before + 1);
});

test("surfaces provider failures as ProviderError", async () => {
  const http = new HttpDirectoryProvider({
    baseUrl,
    endpoints: { users: "/users", user: "/users/{id}", roles: "/roles", orgUnits: "/org-units" },
    mapping: {
      itemsPath: "data",
      user: { id: "id", name: "profile.name", roles: "roles", orgUnits: "dept" },
      role: { id: "rid", code: "code", name: "name", kind: "type" },
      orgUnit: { id: "oid", name: "name" },
    },
    retry: 0,
    cacheTtlMs: 0,
  });
  failNext = true;
  await assert.rejects(() => http.listRoles("t1"), (error) => {
    assert.ok(error instanceof ProviderError);
    return error.code === "PROVIDER_UNAVAILABLE";
  });
});


test("opens a circuit after repeated failures and recovers after resetMs", async () => {
  const http = new HttpDirectoryProvider({
    baseUrl,
    endpoints: { users: "/users", user: "/users/{id}", roles: "/roles", orgUnits: "/org-units" },
    mapping: {
      itemsPath: "data",
      user: { id: "id", name: "profile.name", roles: "roles", orgUnits: "dept" },
      role: { id: "rid", code: "code", name: "name", kind: "type" },
      orgUnit: { id: "oid", name: "name" },
    },
    retry: 0,
    cacheTtlMs: 0,
    circuitBreaker: { failureThreshold: 1, resetMs: 250 },
  });
  failNext = true;
  await assert.rejects(() => http.listRoles("t1"));
  const afterFirst = requests;
  await assert.rejects(() => http.listRoles("t1"), (error) => {
    assert.ok(error instanceof ProviderError);
    return error.message.includes("circuit");
  });
  assert.equal(requests, afterFirst);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const roles = await http.listRoles("t1");
  assert.equal(roles[0].code, "manager");
});


test("reads a provider-native org tree endpoint", async () => {
  const http = new HttpDirectoryProvider({
    baseUrl,
    endpoints: {
      users: "/users",
      roles: "/roles",
      orgUnits: "/org-units",
      orgUnitTree: "/org-units/tree",
    },
    mapping: {
      itemsPath: "data",
      user: { id: "id", name: "profile.name" },
      role: { id: "rid", code: "code", name: "name" },
      orgUnit: { id: "oid", name: "name", parentId: "parentId", path: "path" },
    },
    cacheTtlMs: 0,
  });
  const tree = await http.listOrgUnitTree("t1");
  assert.equal(tree[0].name, "研发部");
  assert.equal(tree[0].children[0].name, "平台组");
});
