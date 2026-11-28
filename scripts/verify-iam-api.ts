#!/usr/bin/env node
/**
 * 系统管理端点的契约测试（N 卡 R2-A / 决策 2「端点内复用 iam set 语义」）。
 *
 *   node --no-warnings scripts/verify-iam-api.ts
 *
 * 为什么单开一道门禁：这段代码决定**谁能给人提权**。失败模式很难看：
 *   ① 无身份也能写 → 任何能打到端点的人给自己加 super_admin；
 *   ② 首次引导开放给端点 → 谁先到谁占坑（本机 CLI 才有「能读写项目目录」这个门槛）；
 *   ③ 现有文件坏了还硬写 → 用一份新授权盖掉一份读不懂的授权，旧内容再无痕迹；
 *   ④ 端点与 CLI 各写一套校验 → 迟早出现「页面能存、CLI 拒绝」，最后没人知道哪条可信。
 *
 * 这些都不需要起 Fastify：handler 是纯函数（见 systemApi.ts 的设计说明），
 * 而服务端要 Node 24+ 的 wasm，起真服务在 CI 上不保证。
 * 「两入口同结论」这条验收因此变成**逐条对拍** `applyIamSet`（CLI 走这条）与 `handleIamPut`。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = new URL("..", import.meta.url).pathname;
const { applyIamSet, countSuperAdmins, isSuperAdmin, readIam, validateIamAuth } = await import(`${root}modu-server/src/iamWrite.ts`);
const { handleIamGet, handleIamPut } = await import(`${root}modu-server/src/systemApi.ts`);

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 400)}`}`);
  }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-iam-api-"));
let seq = 0;

function iamFixture(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    users: [
      { id: "u1", username: "alice", nickname: "爱丽丝" },
      { id: "u2", username: "bob", nickname: "鲍勃" },
    ],
    roles: [
      { id: "r1", code: "super_admin", name: "超管" },
      { id: "r2", code: "viewer", name: "只读" },
    ],
    userRoles: [
      { userId: "u1", roleId: "r1" },
      { userId: "u2", roleId: "r2" },
    ],
    orgs: [{ id: "o1", name: "总部" }],
    rolePermissions: [{ roleId: "r1", permission: "modu.page.home.read" }],
    ...overrides,
  };
}

/** 建一个有 iam.json 的项目（传 null 表示不建文件） */
function makeProject(iam: unknown | null): string {
  const dir = path.join(tmp, `proj-${seq++}`);
  mkdirSync(path.join(dir, ".modu"), { recursive: true });
  writeFileSync(path.join(dir, ".modu", "project.json"), `${JSON.stringify({ id: `p${seq}` })}\n`);
  if (iam !== null) writeFileSync(path.join(dir, ".modu", "iam.json"), `${JSON.stringify(iam, null, 2)}\n`);
  return dir;
}

function readIamFile(dir: string): unknown {
  return JSON.parse(readFileSync(path.join(dir, ".modu", "iam.json"), "utf8"));
}

function backupsOf(dir: string): string[] {
  const backupDir = path.join(dir, ".modu", ".backup");
  return existsSync(backupDir) ? readdirSync(backupDir).filter((name) => name.startsWith("iam-")) : [];
}

function auditLines(dir: string): string[] {
  const file = path.join(dir, ".modu", "audit", "admin.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : [];
}

console.log("系统管理端点 / IAM（R2-A）");

// ---- 1. 读 ----
{
  const dir = makeProject(iamFixture());
  check("无身份读 → 401", handleIamGet({ projectDir: dir }).status === 401);
  const asAlice = handleIamGet({ projectDir: dir, actor: "alice" });
  check("超管读 → 200", asAlice.status === 200, asAlice.body);
  check("返回 iam 内容", Boolean((asAlice.body as { iam?: unknown }).iam));
  check("超管 canWrite=true", (asAlice.body as { canWrite?: boolean }).canWrite === true);
  check("读的返回体不含任何凭据字段", !JSON.stringify(asAlice.body).includes("passwordHash"));

  const asBob = handleIamGet({ projectDir: dir, actor: "bob" });
  check("非超管读得到内容但 canWrite=false", asBob.status === 200 && (asBob.body as { canWrite?: boolean }).canWrite === false, asBob.body);

  const member = handleIamGet({ projectDir: dir, actor: "carol" });
  check("不在授权里的人也能读（矩阵要对实施人员可见）但不可写", member.status === 200 && (member.body as { canWrite?: boolean }).canWrite === false);

  const noIam = handleIamGet({ projectDir: makeProject(null), actor: "alice" });
  check("没有 iam.json → 200 + iam:null（新项目不是错误）", noIam.status === 200 && (noIam.body as { iam?: unknown }).iam === null, noIam.body);

  const notProject = handleIamGet({ projectDir: path.join(tmp, "nope"), actor: "alice" });
  check("不是项目目录 → 404", notProject.status === 404);
}

// ---- 2. 写的四类拒绝 ----
{
  check("无身份写 → 401", handleIamPut({ projectDir: makeProject(iamFixture()) }, iamFixture()).status === 401);

  const bootstrap = handleIamPut({ projectDir: makeProject(null), actor: "alice" }, iamFixture());
  check("没有 iam.json 时端点拒绝引导（409）", bootstrap.status === 409, bootstrap.body);
  check(
    "拒绝理由指向 CLI 引导（本机可写目录才是真门槛）",
    String((bootstrap.body as { message?: string }).message).includes("modu admin iam set"),
    bootstrap.body,
  );

  const dir = makeProject(iamFixture());
  const notAdmin = handleIamPut({ projectDir: dir, actor: "bob" }, iamFixture({ users: [] }));
  check("非超管写 → 403", notAdmin.status === 403, notAdmin.body);
  check("403 时文件未被改动", countSuperAdmins(readIamFile(dir) as never) === 1);

  const broken = makeProject({ version: 1, users: "not-an-array" });
  const brokenWrite = handleIamPut({ projectDir: broken, actor: "alice" }, iamFixture());
  check("现有文件坏了 → 409（不覆盖读不懂的授权）", brokenWrite.status === 409, brokenWrite.body);
  check("坏的现有文件保持原样", JSON.parse(readFileSync(path.join(broken, ".modu", "iam.json"), "utf8")).users === "not-an-array");
}

// ---- 3. 候选内容本身不合法 ----
{
  const dir = makeProject(iamFixture());
  const before = readFileSync(path.join(dir, ".modu", "iam.json"), "utf8");

  const dangling = handleIamPut({ projectDir: dir, actor: "alice" }, iamFixture({
    userRoles: [{ userId: "u1", roleId: "r1" }, { userId: "ghost", roleId: "r2" }],
  }));
  check("引用不存在的用户 → 400", dangling.status === 400, dangling.body);
  check("拒绝时给出具体位置", (dangling.body as { problems?: string[] }).problems?.some((p: string) => p.includes("ghost")) === true);

  const noAdmin = handleIamPut({ projectDir: dir, actor: "alice" }, iamFixture({
    userRoles: [{ userId: "u2", roleId: "r2" }],
  }));
  check("删掉最后一个超管 → 400（超管兜底）", noAdmin.status === 400, noAdmin.body);

  const withCred = handleIamPut({ projectDir: dir, actor: "alice" }, iamFixture({
    users: [{ id: "u1", username: "alice", passwordHash: "x" }, { id: "u2", username: "bob" }],
  }));
  check("候选里混入 passwordHash → 400（凭据不得进项目文件）", withCred.status === 400, withCred.body);

  check("三次拒绝后原始文件逐字节未变", readFileSync(path.join(dir, ".modu", "iam.json"), "utf8") === before);
  check("拒绝不产生备份（备份意味着可能已写过）", backupsOf(dir).length === 0);
  check("拒绝不产生审计", auditLines(dir).length === 0);
}

// ---- 4. 成功写入：备份 + 审计 + 原子替换 ----
{
  const dir = makeProject(iamFixture());
  const next = iamFixture({
    users: [
      { id: "u1", username: "alice", nickname: "爱丽丝" },
      { id: "u2", username: "bob", nickname: "鲍勃" },
      { id: "u3", username: "carol", nickname: "卡罗" },
    ],
    userRoles: [
      { userId: "u1", roleId: "r1" },
      { userId: "u2", roleId: "r2" },
      { userId: "u3", roleId: "r2" },
    ],
  });
  const ok = handleIamPut({ projectDir: dir, actor: "alice" }, next);
  check("合法写入 → 200", ok.status === 200, ok.body);
  check("文件已更新", (readIamFile(dir) as { users: unknown[] }).users.length === 3);
  check("写了备份", backupsOf(dir).length === 1, backupsOf(dir));
  check("返回体给备份文件名（不给绝对路径）", typeof (ok.body as { backup?: string }).backup === "string" && !String((ok.body as { backup?: string }).backup).includes("/"));

  const audit = auditLines(dir);
  check("写了审计", audit.length === 1, audit);
  const entry = JSON.parse(audit[0]!) as { action: string; actor: string; summary: string };
  check("审计 action = iam.set", entry.action === "iam.set", entry.action);
  check("审计记的是真实 actor（不是 $USER）", entry.actor === "alice", entry.actor);
  check("审计摘要含变更前后计数", entry.summary.includes("users 2→3"), entry.summary);

  check("没有残留临时文件（原子替换）", !readdirSync(path.join(dir, ".modu")).some((name) => name.includes(".tmp-")));
}

// ---- 5. 无变化不写盘 ----
{
  const dir = makeProject(iamFixture());
  const same = handleIamPut({ projectDir: dir, actor: "alice" }, iamFixture());
  check("内容相同 → 200 + unchanged", same.status === 200 && (same.body as { unchanged?: boolean }).unchanged === true, same.body);
  check("无变化不产生备份（否则 .backup 会被「保存」按钮堆满）", backupsOf(dir).length === 0);
  check("无变化不产生审计", auditLines(dir).length === 0);
}

// ---- 6. 两入口对拍：同一份候选，CLI 与端点的结论必须一致 ----
{
  const cases: Array<{ name: string; build: (base: ReturnType<typeof iamFixture>) => unknown; expectOk: boolean }> = [
    { name: "合法新增用户", build: (base) => ({ ...base, users: [...base.users, { id: "u9", username: "dave" }] }), expectOk: true },
    { name: "引用不存在的角色", build: (base) => ({ ...base, userRoles: [...base.userRoles, { userId: "u1", roleId: "ghost" }] }), expectOk: false },
    { name: "删掉全部超管", build: (base) => ({ ...base, userRoles: [{ userId: "u2", roleId: "r2" }] }), expectOk: false },
    { name: "version 不对", build: (base) => ({ ...base, version: 2 }), expectOk: false },
    { name: "org parentId 悬空", build: (base) => ({ ...base, orgs: [{ id: "o2", name: "分部", parentId: "ghost" }] }), expectOk: false },
    { name: "权限码为空串", build: (base) => ({ ...base, rolePermissions: [{ roleId: "r1", permission: "" }] }), expectOk: false },
    { name: "内容不是对象", build: () => ["nope"], expectOk: false },
  ];
  let sameVerdict = 0;
  for (const testCase of cases) {
    // CLI 路径：applyIamSet（admin.ts 直接调它）
    const cliDir = makeProject(iamFixture());
    const candidate = testCase.build(iamFixture());
    const cli = applyIamSet({ projectDir: cliDir, candidate, actor: "alice" });
    // 端点路径：handleIamPut（内部同样调 applyIamSet，但前置授权/引导/坏文件判定在它这层）
    const apiDir = makeProject(iamFixture());
    const api = handleIamPut({ projectDir: apiDir, actor: "alice" }, candidate);
    const agree = cli.ok === testCase.expectOk && (api.status === 200) === testCase.expectOk;
    if (agree) sameVerdict += 1;
    check(`两入口同结论：${testCase.name}（${testCase.expectOk ? "通过" : "拒绝"}）`, agree, { cli: cli.ok, api: api.status });
  }
  check("七组候选全部同结论", sameVerdict === cases.length, `${sameVerdict}/${cases.length}`);
}

// ---- 7. 纯函数：isSuperAdmin / validateIamAuth 的边界 ----
{
  const file = iamFixture() as never;
  check("isSuperAdmin：按 username 命中", isSuperAdmin(file, "alice") === true);
  check("isSuperAdmin：按 id 命中", isSuperAdmin(file, "u1") === true);
  check("isSuperAdmin：普通用户为 false", isSuperAdmin(file, "bob") === false);
  check("isSuperAdmin：不存在的人为 false", isSuperAdmin(file, "nobody") === false);
  check("isSuperAdmin：actor 为空为 false", isSuperAdmin(file, undefined) === false && isSuperAdmin(file, "") === false);
  check("isSuperAdmin：没有 super_admin 角色时为 false", isSuperAdmin(iamFixture({ roles: [{ id: "r2", code: "viewer" }] }) as never, "alice") === false);

  check("validateIamAuth：合法文件零问题", validateIamAuth(iamFixture()).length === 0, validateIamAuth(iamFixture()));
  check("validateIamAuth：username 重复被抓", validateIamAuth(iamFixture({ users: [{ id: "a", username: "x" }, { id: "b", username: "x" }] })).some((p: string) => p.includes("重复")));
  check("validateIamAuth：userRoles 悬空被抓", validateIamAuth(iamFixture({ userRoles: [{ userId: "ghost", roleId: "r1" }] })).length > 0);
  check("validateIamAuth：缺数组被抓", validateIamAuth({ version: 1 }).length >= 5, validateIamAuth({ version: 1 }).length);

  const read = readIam(makeProject(null));
  check("readIam：没有文件时不返回空对象（空对象会被当成一份授权）", read.iam === undefined);
}

// ---- 8. HTTP 守卫（AGENTS.md 铁律 2 v2.11 ③④）：管理面鉴权 / 命令 401 / permission 缺省拒绝 / 附件 / token 生命周期 ----
// 起**真 serve**（同 verify:multi-app 的做法）：上面 1-7 节测纯函数，这里测 main.ts 装配层的纪律。
// 前半段用**同密钥自签 JWT**（serve 以 MODU_JWT_SECRET 启动，门禁同一 secret 签 token）——
// 它把「身份从 token 来」这条链路走通，又不必先把口令铺进库里；
// 后半段（token 生命周期）则走**真实登录**：口令由 `PUT /api/system/users/:id/credential`
// 首设（v2.11 ③ 之后这条 HTTP 引导是存在的），于是 refresh / logout / 改口令失效都有活 token 可测。
{
  const { spawn } = await import("node:child_process");
  const http = await import("node:http");
  const { createJwtAuth } = await import(`${root}modu-server/src/jwtAuth.ts`);
  const SECRET = "iam-api-gate-secret";
  const portBase = 36000 + (process.pid % 200) + 60;
  const httpTmp = path.join(os.tmpdir(), `modu-iam-api-http-${process.pid}`);
  rmSync(httpTmp, { recursive: true, force: true });
  mkdirSync(httpTmp, { recursive: true });

  function writeProject(dir: string, tier: "password" | "none"): void {
    mkdirSync(path.join(dir, ".modu"), { recursive: true });
    writeFileSync(
      path.join(dir, ".modu", "project.json"),
      `${JSON.stringify({ version: 1, id: `p-${tier}`, title: `HTTP 守卫（${tier}）`, auth: tier, features: ["pages"] }, null, 2)}\n`,
    );
    writeFileSync(
      path.join(dir, ".modu", "iam.json"),
      `${JSON.stringify(
        {
          version: 1,
          users: [
            // status 必须显式写：iamFile.ts 的 toState 原样透传 users，login/refresh 的
            // 守卫是 `status !== "active"` 即拒（logicService.ts:928 / main.ts:1058），
            // 缺 status 的用户处处当「非 active」——真实登录链要跑得起来。
            { id: "u-alice", username: "alice", nickname: "超管", status: "active" },
            { id: "u-bob", username: "bob", nickname: "视图", status: "active" },
          ],
          roles: [
            { id: "r-super", code: "super_admin", name: "超管" },
            { id: "r-view", code: "viewer", name: "视图" },
          ],
          userRoles: [
            { userId: "u-alice", roleId: "r-super" },
            { userId: "u-bob", roleId: "r-view" },
          ],
          orgs: [{ id: "o1", name: "总部" }],
          rolePermissions: [
            { roleId: "r-view", permissionCode: "biz.http.*" },
            { roleId: "r-view", permissionCode: "modu.attachment.write" },
            { roleId: "r-view", permissionCode: "modu.attachment.read" },
          ],
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      path.join(dir, ".modu", "models.json"),
      `${JSON.stringify(
        [
          { version: 1, id: "row", table: "row", title: "行", columns: [{ name: "k", type: "string", required: true }] },
          {
            version: 1,
            id: "notification",
            table: "notifications",
            title: "通知",
            columns: [
              { name: "ref", type: "string", required: true, unique: true },
              { name: "event", type: "string" },
              { name: "source_app", type: "string" },
              { name: "title", type: "string" },
              { name: "received_at", type: "string" },
            ],
          },
        ],
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      path.join(dir, ".modu", "commands.json"),
      `${JSON.stringify(
        [
          { id: "http.ok", permission: "biz.http.run", idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.row", values: { k: "$input.k" } }] },
          { id: "http.public", permission: null, idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.row", values: { k: "$input.k" } }] },
          // 供 hook command 验证「插槽拒绝 → 422」：payload 缺 q 时 persist 报 STEP_REF_DANGLING
          { id: "http.gate", permission: null, idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.row", values: { k: "$input.k", q: "$input.q" } }] },
          // 故意漏配 permission：v2.11 ④ 缺省拒绝
          { id: "http.noperm", idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.row", values: { k: "$input.k" } }] },
          // 声明了权限码，但 viewer 角色没有它（`biz.http.*` 通配不覆盖 biz.secret.run）
          { id: "http.secret", permission: "biz.secret.run", idempotentBy: ["k"], slots: {}, persist: [{ kind: "insert", resource: "modu_app.row", values: { k: "$input.k" } }] },
        ],
        null,
        2,
      )}\n`,
    );
  }

  async function startServe(dir: string, port: number, extraEnv: Record<string, string> = {}): Promise<ReturnType<typeof spawn>> {
    const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
      env: { ...process.env, MODU_PROJECT_DIR: dir, VITE_PORT_SERVER: String(port), MODU_JWT_SECRET: SECRET, MODU_SCHEDULER_LOCK: "off", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout.on("data", (chunk) => { log += String(chunk); });
    child.stderr.on("data", (chunk) => { log += String(chunk); });
    // 就绪预算 180s（与 verify-server / verify-multi-app 同口径）：PGlite 冷启动 + 骨架
    // v1 升级 + 项目表迁移 + 铺底种子，实测冷路径可逼近 30s——30s 预算在负载下稳定假红
    // （2026-11-05 实测：password/none 两档连续三轮「serve 未就绪」，日志停在骨架升级后）。
    for (let i = 0; i < 600; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) return child;
      } catch { /* 未就绪 */ }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    child.kill("SIGKILL");
    throw new Error(`serve 未就绪：${log.slice(-800)}`);
  }

  const get = async (url: string, token?: string): Promise<{ status: number; body: string; headers: Headers }> => {
    const res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.status, body: await res.text(), headers: res.headers };
  };
  const post = async (url: string, body: unknown, token?: string): Promise<{ status: number; json: unknown }> => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    let json: unknown;
    try { json = JSON.parse(await res.text()); } catch { json = undefined; }
    return { status: res.status, json };
  };
  const put = async (url: string, body: unknown, token?: string): Promise<{ status: number; json: unknown }> => {
    const res = await fetch(url, {
      method: "PUT",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    let json: unknown;
    try { json = JSON.parse(await res.text()); } catch { json = undefined; }
    return { status: res.status, json };
  };
  /** 401 的原因码有两种形状：管理面守卫是顶层 `code`（main.ts requireAdmin），auth 路由是 `error.code` */
  const codeOf = (json: unknown): string | undefined => {
    const record = (json ?? {}) as Record<string, unknown>;
    if (typeof record.code === "string") return record.code;
    const nested = record.error as Record<string, unknown> | undefined;
    return nested && typeof nested.code === "string" ? nested.code : undefined;
  };
  const bodyCodeOf = (body: string): string | undefined => {
    try {
      return codeOf(JSON.parse(body) as unknown);
    } catch {
      return undefined;
    }
  };

  const jwt = createJwtAuth({ secret: SECRET });
  /*
   * 假 IdP（只绑回环，随本节结束而关）：OIDC 验签此前一条断言都没有——正例要真的 RS256
   * keypair + 真的 /.well-known/jwks.json 才能测 `createRemoteJWKSet`，本机起一个最小
   * 端点比连任何外部 IdP 都干净（零外网纪律）。
   */
  const { generateKeyPair, exportJWK, SignJWT: SignIdToken } = await import("jose");
  const idpKeys = await generateKeyPair("RS256", { extractable: true });
  const idpJwk = { ...(await exportJWK(idpKeys.publicKey)), kid: "gate-key", alg: "RS256", use: "sig" };
  const idpServer = await startFakeIdp(idpJwk);
  const OIDC_ISSUER = `http://127.0.0.1:${idpServer.port}`;
  const signIdToken = async (claims: { sub: string; preferred_username?: string }, issuer = OIDC_ISSUER): Promise<string> =>
    new SignIdToken(claims)
      .setProtectedHeader({ alg: "RS256", kid: "gate-key" })
      .setIssuer(issuer)
      .setSubject(claims.sub)
      .setIssuedAt()
      .setExpirationTime("120s")
      .sign(idpKeys.privateKey);
  function startFakeIdp(jwk: Record<string, unknown>): Promise<{ port: number; close: () => Promise<void> }> {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        if (req.url === "/.well-known/jwks.json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ keys: [jwk] }));
          return;
        }
        if (req.url === "/.well-known/openid-configuration") {
          const address2 = server.address();
          const self = `http://127.0.0.1:${typeof address2 === "object" && address2 ? address2.port : 0}`;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ issuer: self, jwks_uri: `${self}/.well-known/jwks.json` }));
          return;
        }
        res.writeHead(404).end("{}");
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        resolve({ port, close: () => new Promise<void>((done) => server.close(() => done())) });
      });
    });
  }

  // let 而非 const：token 生命周期段会改 alice 的口令，改完之后**连门禁自签的旧 token 一起失效**
  // （判定依据是库里的 credential.updated_at，不看谁签的）。断言完就重新签，后续热生效段照旧可用。
  let alice = await jwt.sign({ id: "u-alice", username: "alice" });
  let bob = await jwt.sign({ id: "u-bob", username: "bob" });

  // --- password 档位：管理面 401/403、命令 401、缺省拒绝、附件全链、token 生命周期 ---
  const pwDir = path.join(httpTmp, "pw");
  writeProject(pwDir, "password");
  // 入向 webhook（L3 事件入向，server-runtime.md §7）：真表落点 + Bearer token（env 解析）。
  // notifications 模型并入 writeProject 的 models.json（那里已有 modu_app.row，覆盖会丢表）。
  writeFileSync(
    path.join(pwDir, ".modu", "hooks.json"),
    JSON.stringify(
      [
        { id: "leave-notify", tokenRef: "MODU_HOOK_PW", into: "modu_app.notifications", fields: { ref: "ref", title: "title", sourceApp: "source_app" }, dedupeBy: "ref" },
        // integration → slot：事件直接进命令插槽（http.public 是显式 permission:null 的公开命令）
        { id: "cmd-inject", tokenRef: "MODU_HOOK_PW", command: "http.public" },
        { id: "cmd-gate", tokenRef: "MODU_HOOK_PW", command: "http.gate" },
      ],
      null,
      2,
    ),
  );
  const pwPort = portBase;
  let pwChild: ReturnType<typeof spawn> | undefined;
  try {
    // TTL 显式覆盖成 3600：既是「MODU_JWT_TTL_SECONDS 真的进了装配」的端到端证据，
    // 也让 refresh 回包里的 expiresIn 成为一个非缺省值（缺省 8h 与代码常量同值，测不出 plumbing）。
    pwChild = await startServe(pwDir, pwPort, { MODU_JWT_TTL_SECONDS: "3600", MODU_HOOK_PW: "pw-hook-token" });
    const base = `http://127.0.0.1:${pwPort}`;
    check("password 档：匿名 GET /api/logic/audit → 401", (await get(`${base}/api/logic/audit`)).status === 401);
    check("password 档：匿名 GET /api/scope/* → 401", (await get(`${base}/api/scope/biz.http.run`)).status === 401);
    check("password 档：匿名 GET /api/apps → 401", (await get(`${base}/api/apps`)).status === 401);
    check("password 档：普通用户（无 modu.studio.access）GET 审计 → 403", (await get(`${base}/api/logic/audit`, bob)).status === 403);
    check("password 档：超管 GET 审计 → 200", (await get(`${base}/api/logic/audit`, alice)).status === 200);
    check("password 档：匿名 POST /api/cmd → 401（写控制器不接匿名）", (await post(`${base}/api/cmd/http.ok`, { input: { k: "1" } })).status === 401);
    check("password 档：匿名 GET /api/prefs → 401", (await get(`${base}/api/prefs/modu.pref.page.view`)).status === 401);
    const bobPrefPut = await put(`${base}/api/prefs/modu.pref.page.view`, { value: { status: "todo", pageSize: 20 } }, bob);
    check("password 档：bob 保存偏好 → 200", bobPrefPut.status === 200 && (bobPrefPut.json as { ok?: boolean }).ok === true, bobPrefPut.json);
    const bobPrefGet = await get(`${base}/api/prefs/modu.pref.page.view`, bob);
    check("password 档：bob 读回自己的偏好", bobPrefGet.status === 200 && (JSON.parse(bobPrefGet.body) as { value?: { status?: string } }).value?.status === "todo", bobPrefGet.body);
    const alicePrefGet = await get(`${base}/api/prefs/modu.pref.page.view`, alice);
    check("password 档：alice 看不到 bob 的偏好", alicePrefGet.status === 200 && (JSON.parse(alicePrefGet.body) as { value?: unknown }).value === null, alicePrefGet.body);
    check("偏好 key 非法 → 400", (await get(`${base}/api/prefs/bad%20key`, bob)).status === 400);
    check("password 档：匿名 GET /api/notifications → 401", (await get(`${base}/api/notifications`)).status === 401);
    const notifications = await get(`${base}/api/notifications`, bob);
    const notificationBody = JSON.parse(notifications.body) as { ok?: boolean; notifications?: unknown[]; unread?: number };
    check("password 档：通知列表 200 + unread 计数", notifications.status === 200 && notificationBody.ok === true && Array.isArray(notificationBody.notifications) && notificationBody.unread === 0, notificationBody);
    const readAll = await post(`${base}/api/notifications/read-all`, {}, bob);
    check("password 档：匿名 GET /api/approvals → 401", (await get(`${base}/api/approvals`)).status === 401);
    const approvals = await get(`${base}/api/approvals`, bob);
    const approvalBody = JSON.parse(approvals.body) as { ok?: boolean; approvals?: unknown[] };
    check("password 档：审批列表 200", approvals.status === 200 && approvalBody.ok === true && Array.isArray(approvalBody.approvals), approvalBody);
    const approvalDefs = await get(`${base}/api/approvals/definitions`, bob);
    const approvalDefsBody = JSON.parse(approvalDefs.body) as { ok?: boolean; definitions?: unknown[] };
    check("password 档：审批定义列表 200", approvalDefs.status === 200 && approvalDefsBody.ok === true && Array.isArray(approvalDefsBody.definitions), approvalDefsBody);
    const delegationCreated = await post(`${base}/api/approvals/delegations`, { to: "u-admin" }, bob);
    const delegationCreatedBody = delegationCreated.json as { ok?: boolean; delegation?: { from?: string; to?: string } };
    check("审批代理：创建自己的代理", delegationCreated.status === 200 && delegationCreatedBody.ok === true && delegationCreatedBody.delegation?.to === "u-admin", delegationCreatedBody);
    const delegationListed = await get(`${base}/api/approvals/delegations`, bob);
    const delegationListedBody = JSON.parse(delegationListed.body) as { ok?: boolean; delegations?: Array<{ to?: string }> };
    check("审批代理：列表可见", delegationListed.status === 200 && delegationListedBody.delegations?.some((item) => item.to === "u-admin"), delegationListedBody);
    check("password 档：匿名 GET /api/history → 401", (await get(`${base}/api/history`)).status === 401);
    check("password 档：匿名 GET /api/print/templates → 401", (await get(`${base}/api/print/templates`)).status === 401);
    const templates = await get(`${base}/api/print/templates`, bob);
    const templatesBody = JSON.parse(templates.body) as { ok?: boolean; templates?: unknown[] };
    check("打印模板列表 200", templates.status === 200 && templatesBody.ok === true && Array.isArray(templatesBody.templates), templatesBody);
    const unknownTemplate = await post(`${base}/api/print/templates/nope/preview`, { data: {} }, bob);
    check("未知打印模板 → 404", unknownTemplate.status === 404, unknownTemplate.json);
    const historyMissing = await get(`${base}/api/history`, bob);
    check("变更历史缺 resource/rowId → 400", historyMissing.status === 400, historyMissing.json);
    const unknownApproval = await post(`${base}/api/approvals/nope/submit`, { resourceId: "r1" }, bob);
    check("未知审批定义 → 404", unknownApproval.status === 404, unknownApproval.json);
    check("password 档：全部已读 200", readAll.status === 200 && (readAll.json as { ok?: boolean }).ok === true, readAll.json);

    const granted = await post(`${base}/api/cmd/http.ok`, { input: { k: "1" } }, bob);
    check("password 档：有权限码的命令可执行", granted.status === 200 && (granted.json as { ok?: boolean }).ok === true, granted.json);
    const denied = await post(`${base}/api/cmd/http.noperm`, { input: { k: "2" } }, alice);
    const deniedJson = denied.json as { ok?: boolean; error?: { code?: string; message?: string } };
    // 两种拒绝必须可区分：「配置漏了权限码」是配置错误（COMMAND_PERMISSION_REQUIRED），
    // 「有权限码但这个人没有」才是授权不足（PERMISSION_DENIED）——混成一个码，实施人员
    // 会去给用户加权限，而真正要修的是 commands.json。
    check(
      "password 档：漏配 permission 的命令被拒（缺省拒绝，COMMAND_PERMISSION_REQUIRED + 403）",
      denied.status === 403 && deniedJson.ok === false && deniedJson.error?.code === "COMMAND_PERMISSION_REQUIRED",
      { status: denied.status, body: denied.json },
    );
    const unauth = await post(`${base}/api/cmd/http.secret`, { input: { k: "9" } }, bob);
    const unauthJson = unauth.json as { ok?: boolean; error?: { code?: string } };
    check(
      "password 档：已声明权限码但角色不含 → PERMISSION_DENIED + 403（与缺省拒绝可区分）",
      unauth.status === 403 && unauthJson.ok === false && unauthJson.error?.code === "PERMISSION_DENIED",
      { status: unauth.status, body: unauth.json },
    );
    const pub = await post(`${base}/api/cmd/http.public`, { input: { k: "3" } }, bob);
    check("password 档：显式 permission:null 的命令放行（显式豁免）", pub.status === 200 && (pub.json as { ok?: boolean }).ok === true, pub.json);

    const up = await post(`${base}/api/attachments`, { filename: "hello.txt", mime: "text/plain", contentBase64: Buffer.from("你好附件").toString("base64") }, alice);
    const upJson = up.json as { ok?: boolean; attachment?: { id?: string; filename?: string; size?: number } };
    check("password 档：超管上传附件 → 200 + id", up.status === 200 && typeof upJson.attachment?.id === "string", up.json);
    check("附件元数据回 filename/size", upJson.attachment?.filename === "hello.txt" && upJson.attachment?.size === 12, upJson.attachment);
    const down = await get(`${base}/api/attachments/${upJson.attachment?.id}`, bob);
    check("password 档：有 read 权限的用户下载附件 → 内容一致", down.status === 200 && down.body === "你好附件", down.body);
    check("下载响应 Content-Disposition: attachment（防 inline XSS）", String(down.headers.get("content-disposition") ?? "").startsWith("attachment"), down.headers.get("content-disposition"));
    const big = await post(`${base}/api/attachments`, { filename: "big.bin", contentBase64: Buffer.alloc(11 * 1024 * 1024 + 1).toString("base64") }, alice);
    const bigJson = big.json as { error?: { code?: string } };
    check("超限附件 → 413 ATTACHMENT_TOO_LARGE", big.status === 413 || bigJson?.error?.code === "ATTACHMENT_TOO_LARGE", big.json);
    const listed = await get(`${base}/api/attachments`, alice);
    const listedBody = JSON.parse(listed.body) as { ok?: boolean; attachments?: Array<{ id?: string }> };
    check("附件管理器：列表返回自己的附件", listed.status === 200 && listedBody.attachments?.some((item) => item.id === upJson.attachment?.id), listedBody);
    const deletedAttachment = await fetch(`${base}/api/attachments/${upJson.attachment?.id}`, { method: "DELETE", headers: { authorization: `Bearer ${alice}` } });
    check("附件管理器：删除自己的附件", deletedAttachment.status === 200, await deletedAttachment.text());
    const gone = await get(`${base}/api/attachments/${upJson.attachment?.id}`, bob);
    check("删除后下载 → 404", gone.status === 404, gone.body);

    /*
     * ---- token 生命周期（v2.11 ③）----
     * 此前这三件事是「代码有、断言无」的裸能力：滑动续期、登出吊销、改口令使旧 token 失效。
     * 回归表现得很隐蔽——续期若退化成「延长同一张票」，旧 token 继续流通，登出也就形同虚设；
     * 改口令失效若坏掉，被盗用的旧 token 在口令重置后仍然好用。所以每条都要活 token 实测。
     */
    const firstPass = "iam-api-first-pass";
    const secondPass = "iam-api-second-pass";
    const setCred = await put(`${base}/api/system/users/u-alice/credential`, { password: firstPass }, alice);
    check("首口令可经管理端点设置（iam.json 在场 + 超管身份）", setCred.status === 200 && (setCred.json as { ok?: boolean }).ok === true, setCred.json);
    /*
     * 首口令一落库，「改口令即失效」立刻回头把**门禁自签的那张 alice 票**判作废（它的 iat
     * 早于 updated_at）。这条纪律对谁都生效，包括测试自己——重签一张再继续这一段。
     * 睡 1.2s 是因为判定按秒取整（同秒内的新旧先后无法分辨）。
     */
    await new Promise((resolve) => setTimeout(resolve, 1200));
    alice = await jwt.sign({ id: "u-alice", username: "alice" });
    check("口令过短被拒（400，不落摘要）", (await put(`${base}/api/system/users/u-bob/credential`, { password: "123" }, alice)).status === 400);
    check("匿名设置他人口令被拒（401）", (await put(`${base}/api/system/users/u-bob/credential`, { password: "abcdef" })).status === 401);
    check("给 IAM 里不存在的用户设口令 → 404（不是静默建凭据）", (await put(`${base}/api/system/users/u-ghost/credential`, { password: "abcdef" }, alice)).status === 404);

    const login = await post(`${base}/api/auth/login`, { username: "alice", password: firstPass });
    const loginJson = login.json as { token?: string; user?: { id?: string; username?: string } };
    check("真实登录成功（IAM active + 自有凭据表）→ 200 + token", login.status === 200 && typeof loginJson.token === "string", login.json);
    check("登录响应回 user.id/username", loginJson.user?.id === "u-alice" && loginJson.user?.username === "alice", loginJson.user);
    const loginToken = loginJson.token ?? "";
    check("登录后的 token 立即可用于管理面", (await get(`${base}/api/logic/audit`, loginToken)).status === 200);
    check("错口令登录 → 401", (await post(`${base}/api/auth/login`, { username: "alice", password: "wrong-pass" })).status === 401);
    check("缺 username/password → 400", (await post(`${base}/api/auth/login`, { username: "alice" })).status === 400);

    const refreshed = await post(`${base}/api/auth/refresh`, {}, loginToken);
    const refreshJson = refreshed.json as { token?: string; expiresIn?: number };
    check("滑动续期 → 200 + 新 token", refreshed.status === 200 && typeof refreshJson.token === "string" && refreshJson.token !== loginToken, refreshed.json);
    check("TTL 走 MODU_JWT_TTL_SECONDS（本 serve 起 3600，refresh 回 expiresIn）", refreshJson.expiresIn === 3600, refreshJson.expiresIn);
    const oldAfterRefresh = await get(`${base}/api/logic/audit`, loginToken);
    check(
      "续期是**换发**不是延长：旧 token 立即 401 TOKEN_REVOKED",
      oldAfterRefresh.status === 401 && bodyCodeOf(oldAfterRefresh.body) === "TOKEN_REVOKED",
      { status: oldAfterRefresh.status, body: oldAfterRefresh.body.slice(0, 200) },
    );
    check("新 token 可用", (await get(`${base}/api/logic/audit`, refreshJson.token ?? "")).status === 200);

    const loggedOut = await post(`${base}/api/auth/logout`, {}, refreshJson.token ?? "");
    check("登出回执 revoked:true", loggedOut.status === 200 && (loggedOut.json as { revoked?: boolean }).revoked === true, loggedOut.json);
    const afterLogout = await get(`${base}/api/logic/audit`, refreshJson.token ?? "");
    check(
      "登出后该 token 立即失效（401 TOKEN_REVOKED，不是清 localStorage）",
      afterLogout.status === 401 && bodyCodeOf(afterLogout.body) === "TOKEN_REVOKED",
      { status: afterLogout.status, body: afterLogout.body.slice(0, 200) },
    );
    const refreshAnon = await post(`${base}/api/auth/refresh`, {});
    check("无令牌续期 → 401 UNAUTHENTICATED", refreshAnon.status === 401 && codeOf(refreshAnon.json) === "UNAUTHENTICATED", refreshAnon.json);
    const logoutAnon = await post(`${base}/api/auth/logout`, {});
    check("无令牌登出 → 401 UNAUTHENTICATED", logoutAnon.status === 401 && codeOf(logoutAnon.json) === "UNAUTHENTICATED", logoutAnon.json);
    const refreshBogus = await post(`${base}/api/auth/refresh`, {}, "not-a-jwt");
    check("乱填的令牌续期 → 401 TOKEN_INVALID", refreshBogus.status === 401 && codeOf(refreshBogus.json) === "TOKEN_INVALID", refreshBogus.json);

    // 本次改造之前签发的 token 没有 jti → 无法点对点注销。必须是**明确失败**（400 NO_JTI），
    // 不能静默返回 ok：否则「登出了」这件事在旧 token 上永远是假的。
    const { SignJWT } = await import("jose");
    const legacyToken = await new SignJWT({ username: "alice" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u-alice")
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(new TextEncoder().encode(SECRET));
    const legacyLogout = await post(`${base}/api/auth/logout`, {}, legacyToken);
    check("无 jti 的旧令牌登出 → 400 NO_JTI（不谎称已登出）", legacyLogout.status === 400 && codeOf(legacyLogout.json) === "NO_JTI", legacyLogout.json);
    check("无 jti 的旧令牌仍可用于业务判定（只是不能被注销）", (await get(`${base}/api/logic/audit`, legacyToken)).status === 200);

    const relogin = await post(`${base}/api/auth/login`, { username: "alice", password: firstPass });
    const preChangeToken = ((relogin.json as { token?: string }).token) ?? "";
    check("改口令前可重新登录", (await get(`${base}/api/logic/audit`, preChangeToken)).status === 200);
    // 秒粒度对齐（main.ts authenticateRequest）：iat 与 updated_at 都 floor 到秒，
    // 所以「改完口令同一秒内登录」不误杀；代价是 <1s 的模糊窗口——门禁按实现注释睡 1.2s。
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const changePass = await put(`${base}/api/system/users/u-alice/credential`, { password: secondPass }, alice);
    check("改口令成功", changePass.status === 200, changePass.json);
    const afterPassChange = await get(`${base}/api/logic/audit`, preChangeToken);
    check(
      "改口令使旧 token 失效（401 PASSWORD_CHANGED，跨进程判据 = 库里 updated_at）",
      afterPassChange.status === 401 && bodyCodeOf(afterPassChange.body) === "PASSWORD_CHANGED",
      { status: afterPassChange.status, body: afterPassChange.body.slice(0, 200) },
    );
    check("旧口令不再能登录 → 401", (await post(`${base}/api/auth/login`, { username: "alice", password: firstPass })).status === 401);
    const newPassLogin = await post(`${base}/api/auth/login`, { username: "alice", password: secondPass });
    check("新口令可登录，且新 token 即刻可用", newPassLogin.status === 200, newPassLogin.json);
    const justIssued = (newPassLogin.json as { token?: string }).token ?? "";
    check("改口令后同一秒内新签的 token 不被误杀（秒粒度 floor 的意义）", (await get(`${base}/api/logic/audit`, justIssued)).status === 200);

    /*
     * 首登/重置改口令（P2 接线，2026-11-11）。
     *
     * 背景：`packages/core/src/security/password.ts` 早就定义了
     * `SEED_MUST_CHANGE_PASSWORD` / `needsPasswordChange`，但**没有任何写入口**——
     * 标记永远不会被置位，也就永远不会有人被要求改口令。接线后有两种写入口径：
     *   管理员重置 → true（他知道新口令，用户必须换掉）
     *   用户自助改 → false（同一次 update 里清标记）
     * 登录本身不因标记失败：阻断会让「忘了新口令的人」连改口令的入口都到不了。
     */
    const resetPass = "admin-reassigned-1";
    /*
     * 先重签门禁自己的 alice 票：上一段刚改过一次口令，`alice`（iat 更早）已被
     * PASSWORD_CHANGED 判死。睡 1.2s 对齐秒粒度（同 main.ts authenticateRequest 的说明）。
     */
    await new Promise((resolve) => setTimeout(resolve, 1200));
    alice = await jwt.sign({ id: "u-alice", username: "alice" });
    const resetCred = await put(`${base}/api/system/users/u-alice/credential`, { password: resetPass }, alice);
    check(
      "管理员重置口令 → 回执 mustChangePassword:true（标记真的被置位）",
      resetCred.status === 200 && (resetCred.json as { mustChangePassword?: boolean }).mustChangePassword === true,
      resetCred.json,
    );
    const forcedLogin = await post(`${base}/api/auth/login`, { username: "alice", password: resetPass });
    const forcedJson = forcedLogin.json as { token?: string; mustChangePassword?: boolean };
    check("被要求改口令时登录**仍成功**（不阻断，只引导）", forcedLogin.status === 200 && typeof forcedJson.token === "string", forcedLogin.json);
    check("登录响应带 mustChangePassword:true", forcedJson.mustChangePassword === true, forcedJson);
    const forcedToken = forcedJson.token ?? "";

    const anonChange = await put(`${base}/api/auth/password`, { currentPassword: resetPass, newPassword: "self-chosen-1" });
    check("匿名改口令 → 401", anonChange.status === 401, anonChange.json);
    const badInput = await put(`${base}/api/auth/password`, { currentPassword: resetPass }, forcedToken);
    check("缺 newPassword → 400 BAD_INPUT", badInput.status === 400 && codeOf(badInput.json) === "BAD_INPUT", badInput.json);
    const wrongOld = await put(`${base}/api/auth/password`, { currentPassword: "not-my-pass", newPassword: "self-chosen-1" }, forcedToken);
    check(
      "旧口令不符 → 403 PASSWORD_MISMATCH（改密必须验旧，否则 token 泄露即账号丢失）",
      wrongOld.status === 403 && codeOf(wrongOld.json) === "PASSWORD_MISMATCH",
      wrongOld.json,
    );
    const weak = await put(`${base}/api/auth/password`, { currentPassword: resetPass, newPassword: "123" }, forcedToken);
    check("新口令过短 → 400 PASSWORD_TOO_WEAK（强度走 core 的 validatePassword）", weak.status === 400 && codeOf(weak.json) === "PASSWORD_TOO_WEAK", weak.json);
    const same = await put(`${base}/api/auth/password`, { currentPassword: resetPass, newPassword: resetPass }, forcedToken);
    check("新口令与旧口令相同 → 400 PASSWORD_UNCHANGED", same.status === 400 && codeOf(same.json) === "PASSWORD_UNCHANGED", same.json);

    const selfPass = "self-chosen-1";
    const selfChange = await put(`${base}/api/auth/password`, { currentPassword: resetPass, newPassword: selfPass }, forcedToken);
    const selfJson = selfChange.json as { ok?: boolean; token?: string; mustChangePassword?: boolean };
    check("自助改口令成功 → 200 + ok", selfChange.status === 200 && selfJson.ok === true, selfJson);
    check("改密回执 mustChangePassword:false（同一次写里清标记）", selfJson.mustChangePassword === false, selfJson);
    check(
      "改完**换发**新 token（否则 updated_at 前移会把刚用的那枚也判 PASSWORD_CHANGED，用户被踢回登录页）",
      typeof selfJson.token === "string" && selfJson.token !== forcedToken,
      { hasToken: typeof selfJson.token === "string" },
    );
    check("换发的 token 立即可用", (await get(`${base}/api/logic/audit`, selfJson.token ?? "")).status === 200);
    /*
     * 这里**不断言**「改前那枚 token 立刻失效」：失效判定是秒粒度的（iat 与 updated_at 都
     * floor 到秒），而这一段全部动作都在同一秒内完成，于是 `iat < updated_at` 为假——
     * 旧 token 还活着。这不是缺陷，是刻意取舍（放过 1 秒，换「改完立刻重登不被踢」）。
     * 「改口令即失效」的正例在上面的 `afterPassChange`（那里隔了 1.2s 再比对），不重复断言。
     */
    check("被重置掉的口令不再能登录 → 401", (await post(`${base}/api/auth/login`, { username: "alice", password: resetPass })).status === 401);
    const afterSelfChange = await post(`${base}/api/auth/login`, { username: "alice", password: selfPass });
    check(
      "自助改过之后登录不再带 mustChangePassword（标记确实清了，不是只改了口令）",
      afterSelfChange.status === 200 && (afterSelfChange.json as { mustChangePassword?: boolean }).mustChangePassword === false,
      afterSelfChange.json,
    );

    // /health 上「这次用的密钥跨不跨重启」必须机器可查
    const health = JSON.parse((await get(`${base}/health`)).body) as {
      observability?: { ephemeralJwtSecret?: boolean; configReload?: { watchEnabled?: boolean } };
    };
    check("/health.observability.ephemeralJwtSecret=false（本 serve 显式配了 MODU_JWT_SECRET）", health.observability?.ephemeralJwtSecret === false, health.observability);

    // 改完 alice 口令，门禁自签的 alice/bob 旧 token（iat 更早）一并失效——重签后交给后面的热生效段
    alice = await jwt.sign({ id: "u-alice", username: "alice" });
    bob = await jwt.sign({ id: "u-bob", username: "bob" });
    check("改口令后重新自签的 token 恢复可用（iat 不早于 updated_at）", (await get(`${base}/api/logic/audit`, alice)).status === 200);

    // OIDC：本 serve 未配 issuer → 只走「未配置」这条诚实分支（正例用本机假 IdP，见 none 档）
    check("未配置 OIDC 时 id_token 兑换 → 404 明确说明未配置", (await post(`${base}/api/auth/oidc`, { id_token: "whatever" })).status === 404);
    check("OIDC 端点缺 id_token → 400", (await post(`${base}/api/auth/oidc`, {})).status === 400);
    check("未配置 issuer 时 verifyOidc 返回 undefined（而不是放行）", (await createJwtAuth({ secret: SECRET }).verifyOidc("any")) === undefined);

    // TTL / 密钥缺省的装配语义（不起服务也能测准）
    check("未配 MODU_JWT_SECRET 时如实标记 ephemeralSecret=true（重启即全员掉线）", createJwtAuth({}).ephemeralSecret === true);
    check("配了 secret 则不标记 ephemeral", createJwtAuth({ secret: SECRET }).ephemeralSecret === false);
    check("TTL 缺省 8h", createJwtAuth({ secret: SECRET }).ttlSeconds === 8 * 3600);
    const shortLived = createJwtAuth({ secret: SECRET, ttlSeconds: 1 });
    const soonExpired = await shortLived.sign({ id: "u-alice", username: "alice" });
    check("TTL 内可验签", (await shortLived.verify(soonExpired)).sub === "u-alice");
    await new Promise((resolve) => setTimeout(resolve, 1300));
    let expiredCode: string | undefined;
    try {
      await shortLived.verify(soonExpired);
    } catch (error) {
      expiredCode = (error as { code?: string }).code;
    }
    check("到期后 → TOKEN_EXPIRED（写在 token 里，跨进程成立）", expiredCode === "TOKEN_EXPIRED", expiredCode);
    const noSub = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("60s")
      .sign(new TextEncoder().encode(SECRET));
    let noSubCode: string | undefined;
    try {
      await createJwtAuth({ secret: SECRET }).verify(noSub);
    } catch (error) {
      noSubCode = (error as { code?: string }).code;
    }
    check("缺 sub 的 token → TOKEN_INVALID（没有身份声明就不算身份）", noSubCode === "TOKEN_INVALID", noSubCode);
    const wrongKey = await new SignJWT({ username: "alice" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u-alice")
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(new TextEncoder().encode("another-secret"));
    let wrongKeyCode: string | undefined;
    try {
      await createJwtAuth({ secret: SECRET }).verify(wrongKey);
    } catch (error) {
      wrongKeyCode = (error as { code?: string }).code;
    }
    check("别的密钥签的 token → TOKEN_INVALID", wrongKeyCode === "TOKEN_INVALID", wrongKeyCode);

    // 授权热生效（v2.11 ②，iamFile.ts 指纹缓存 + auth.ts ensureEnforcer）：
    // 改 iam.json 摘掉 read 码 → 下一次 allow() 探测到 (mtimeMs,size) 指纹变化重建 enforcer → 立即 403（无需重启）。
    // 该段在本档位断言的末尾执行：后续档位各自独立目录，不受这里的 iam.json 改写影响。
    const iamFile = path.join(pwDir, ".modu", "iam.json");
    const iamNow = JSON.parse(readFileSync(iamFile, "utf8")) as { rolePermissions: Array<{ roleId: string; permissionCode: string }> };
    iamNow.rolePermissions = iamNow.rolePermissions.filter((g) => g.permissionCode !== "modu.attachment.read");
    writeFileSync(iamFile, `${JSON.stringify(iamNow, null, 2)}\n`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    check("iam.json 热生效：摘码后 bob 下载附件立即 403", (await get(`${base}/api/attachments/${upJson.attachment?.id}`, bob)).status === 403);
    check("iam.json 热生效：摘码不影响超管（super_admin 通配）", (await get(`${base}/api/logic/audit`, alice)).status === 200);

    /*
     * ---- 配置热生效的后半（v2.11 ②：改 commands.json 不用重启）----
     * 此前只测了 iam.json 半边，「改配置要重启」这条历史到底去没去，全靠肉眼。
     * 断言分三层：① 监视开关与重载代数可见；② 改了文件之后**新命令真能执行**（不是只加计数器）；
     * ③ 坏配置被拒收时旧配置继续服务（先验后换），并且修好之后能恢复。
     */
    type ReloadView = {
      observability?: {
        configReload?: {
          watchEnabled?: boolean;
          files?: string[];
          apps?: Array<{ id: string; generation: number; source?: string; rejected?: { problems?: string[] } | null }>;
        };
      };
    };
    const readReload = async (): Promise<ReloadView["observability"]> =>
      (JSON.parse((await get(`${base}/health`)).body) as ReloadView).observability;
    /** 轮询等重载落地（监视是 1s 定时器 + 重启一次真装配），最多 30s */
    const waitForGeneration = async (expected: number): Promise<ReloadView["observability"] | undefined> => {
      for (let i = 0; i < 100; i++) {
        const observability = await readReload();
        if ((observability?.configReload?.apps?.[0]?.generation ?? -1) === expected) return observability;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return undefined;
    };

    const bootReload = await readReload();
    check("配置监视默认开启（MODU_CONFIG_WATCH 未设 = 开）", bootReload?.configReload?.watchEnabled === true, bootReload?.configReload);
    check("监视盯的是逻辑四键 + functions", (bootReload?.configReload?.files ?? []).length >= 4, bootReload?.configReload?.files);
    check("启动代数为 0、来源 boot", bootReload?.configReload?.apps?.[0]?.generation === 0 && bootReload?.configReload?.apps?.[0]?.source === "boot", bootReload?.configReload?.apps);

    const commandsFile = path.join(pwDir, ".modu", "commands.json");
    const baseCommands = JSON.parse(readFileSync(commandsFile, "utf8")) as unknown[];
    /** 在跑的 bundle 里有哪些命令 id（/api/logic/bundle 读的就是 service.bundle） */
    const bundleSnapshot = async (): Promise<{ status: number; ids: string[] }> => {
      const res = await get(`${base}/api/logic/bundle`, alice);
      const bundle = bodyCodeOf(res.body) ? {} : (JSON.parse(res.body) as { commands?: Array<{ id: string }> });
      return { status: res.status, ids: (bundle.commands ?? []).map((c) => c.id) };
    };
    const beforeWatch = await bundleSnapshot();
    check("重载前在跑的 bundle 里没有新命令（变更确实还没生效）", beforeWatch.status === 200 && !beforeWatch.ids.includes("http.watched"), beforeWatch);
    const watchedCommand = {
      id: "http.watched",
      permission: null,
      idempotentBy: ["k"],
      slots: {},
      persist: [{ kind: "insert", resource: "modu_app.row", values: { k: "$input.k" } }],
    };
    writeFileSync(commandsFile, `${JSON.stringify([...baseCommands, watchedCommand], null, 2)}\n`);
    const reloaded = await waitForGeneration(1);
    check("改 commands.json → 热重载落地（第 1 代配置在跑，来源 watch）", reloaded?.configReload?.apps?.[0]?.generation === 1 && reloaded?.configReload?.apps?.[0]?.source === "watch", reloaded?.configReload?.apps);
    const afterWatch = await bundleSnapshot();
    check("bundle 重建后含新命令（v2.11 ②「改配置不用重启」的后半）", afterWatch.status === 200 && afterWatch.ids.includes("http.watched"), afterWatch);
    const watchedRun = await post(`${base}/api/cmd/http.watched`, { input: { k: "watched-1" } }, alice);
    check(
      "新命令不重启即可执行（热重建真的换掉了在跑的 bundle，不是只加计数器）",
      watchedRun.status === 200 && (watchedRun.json as { ok?: boolean }).ok === true,
      watchedRun.json,
    );

    // 坏配置：同一 id 写两遍 → LOGIC_ID_DUP。拒收后**旧配置继续服务**（先验后换）。
    const goodCommands = readFileSync(commandsFile, "utf8");
    writeFileSync(commandsFile, `${JSON.stringify([...baseCommands, watchedCommand, watchedCommand], null, 2)}\n`);
    let rejectedView: ReloadView["observability"] | undefined;
    for (let i = 0; i < 100; i++) {
      rejectedView = await readReload();
      if (rejectedView?.configReload?.apps?.[0]?.rejected) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const rejected = rejectedView?.configReload?.apps?.[0];
    check("坏配置被拒收（可见的问题清单，含 LOGIC_ID_DUP）", String(rejected?.rejected?.problems?.join(" ")).includes("LOGIC_ID_DUP"), rejected?.rejected);
    check("拒收时代数不变（第 1 代继续在跑 = 旧配置没被换掉）", rejected?.generation === 1, rejected);
    check("坏配置期间旧命令继续服务", (await post(`${base}/api/cmd/http.watched`, { input: { k: "still-old" } }, alice)).status === 200);
    writeFileSync(commandsFile, goodCommands);
    const recovered = await waitForGeneration(2);
    check("修好配置后自动恢复（第 2 代在跑，坏配置不留残余状态）", recovered?.configReload?.apps?.[0]?.generation === 2, recovered?.configReload?.apps);
    check("恢复后 /health 的拒收记录清空", (recovered?.configReload?.apps?.[0]?.rejected ?? null) === null, recovered?.configReload?.apps?.[0]);

    /*
     * 目录形态（2026-11-20）：`commands/` 与 `commands.json` 语义等价，**指纹必须覆盖目录**，
     * 否则项目拆分后「改配置不生效」会静默回归（而且只在拆分项目上回归——最坏的那种）。
     * 这里把单文件搬成目录、再加一条命令，期待第 3 代在跑且 bundle 里两条都在。
     */
    const commandsDir = path.join(pwDir, ".modu", "commands");
    mkdirSync(commandsDir, { recursive: true });
    writeFileSync(
      path.join(commandsDir, "http.json"),
      `${JSON.stringify([...baseCommands, watchedCommand, { ...watchedCommand, id: "http.dirwatched" }], null, 2)}\n`,
    );
    rmSync(commandsFile, { force: true });
    const dirReloaded = await waitForGeneration(3);
    check(
      "目录形态（commands/*.json）改动 → 热重载同样生效（指纹覆盖目录，不是只盯单文件）",
      dirReloaded?.configReload?.apps?.[0]?.generation === 3 && dirReloaded?.configReload?.apps?.[0]?.source === "watch",
      dirReloaded?.configReload?.apps,
    );
    const dirSnapshot = await bundleSnapshot();
    check(
      "目录形态重建的 bundle 两条命令都在（拆分没有把配置读丢）",
      dirSnapshot.status === 200 && dirSnapshot.ids.includes("http.watched") && dirSnapshot.ids.includes("http.dirwatched"),
      dirSnapshot,
    );
  } catch (error) {
    check("password 档 serve 起服并跑完守卫断言", false, error instanceof Error ? error.message : String(error));
  } finally {
    pwChild?.kill("SIGKILL");
  }

  // --- 入向 webhook HTTP 接线（L3 事件入向，server-runtime.md §7）：
  //     路由存在、Bearer 解析、审计落库、auth 档位无关——hook 是机器对机器，判定只认 token ---
  {
    const hookPort = portBase + 7; // 避开 none 档的 portBase+1
    let hookChild: ReturnType<typeof spawn> | undefined;
    try {
      hookChild = await startServe(pwDir, hookPort, { MODU_HOOK_PW: "pw-hook-token", MODU_HOOK_PW_SIG: "wf-sig-secret" });
      const hookBase = `http://127.0.0.1:${hookPort}`;
      const postHook = async (body: unknown, token?: string, hookId = "leave-notify") =>
        fetch(`${hookBase}/api/hooks/${hookId}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        });
      const okPush = await postHook({ name: "leave.approved", createdAt: "2026-11-06T00:00:00Z", payload: { ref: "hook-1", title: "LV-1 准了", sourceApp: "leave" } }, "pw-hook-token");
      check("hook 正确投递 → 201（HTTP 接线：Bearer 解析 + 真表落点）", okPush.status === 201, await okPush.json().catch(() => undefined));
      const dupPush = await postHook({ name: "leave.approved", payload: { ref: "hook-1" } }, "pw-hook-token");
      const dupBody = (await dupPush.json().catch(() => undefined)) as { duplicate?: boolean } | undefined;
      check("hook 重复推送 → 200 duplicate 零新写（幂等是对端常态）", dupPush.status === 200 && dupBody?.duplicate === true, dupBody);
      const badToken = await postHook({ name: "x", payload: { ref: "h2" } }, "wrong");
      check("hook 错误 token → 401 HOOK_UNAUTHORIZED", badToken.status === 401, badToken.status);
      const unknownHook = await postHook({ name: "x", payload: {} }, "pw-hook-token", "no-such-hook");
      check("hook 未知 id → 404 HOOK_NOT_FOUND", unknownHook.status === 404, unknownHook.status);
      const unauth = await postHook({ name: "x", payload: {} });
      check("hook 缺 token → 401（hook 判定与登录态无关，只认 Bearer）", unauth.status === 401, unauth.status);
      // integration → slot 的 HTTP 接线：hook 不写表，payload 进命令，返回命令 runId
      const cmdPush = await postHook({ name: "leave.approved", payload: { k: "hook-command-1" } }, "pw-hook-token", "cmd-inject");
      const cmdPushBody = (await cmdPush.json().catch(() => undefined)) as { ok?: boolean; runId?: string } | undefined;
      check(
        "hook command 目标 → 200 + 命令 runId（事件注入 slot，而不是直写表）",
        cmdPush.status === 200 && cmdPushBody?.ok === true && typeof cmdPushBody.runId === "string",
        cmdPushBody,
      );
      const gatePush = await postHook({ name: "leave.approved", payload: { k: "gate-1" } }, "pw-hook-token", "cmd-gate");
      const gatePushBody = (await gatePush.json().catch(() => undefined)) as { ok?: boolean; error?: { code?: string } } | undefined;
      check(
        "hook command 目标：插槽拒绝（缺必填 input）→ 422 + 命令错误码（slot 可拦截入向 integration）",
        gatePush.status === 422 && gatePushBody?.ok === false && gatePushBody.error?.code === "STEP_REF_DANGLING",
        gatePushBody,
      );

      // ---- HMAC 验签 HTTP 接线（M2①/L17，workflow-binding.md §10.1-B）：引擎信封格式 + 原始请求体 ----
      // hooks.json 每请求现读：现场追加一条 signature-only hook（无 tokenRef——HMAC 可独立成认证）
      writeFileSync(
        path.join(pwDir, ".modu", "hooks.json"),
        `${JSON.stringify(
          [
            { id: "leave-notify", tokenRef: "MODU_HOOK_PW", into: "modu_app.notifications", fields: { ref: "ref", title: "title", sourceApp: "source_app" }, dedupeBy: "ref" },
            { id: "wf-sig", into: "modu_app.notifications", signature: { secretRef: "MODU_HOOK_PW_SIG" }, fields: { ref: "ref", title: "title" }, dedupeBy: "ref" },
          ],
          null,
          2,
        )}\n`,
      );
      const { signWorkflowPayload } = await import(`${root}/modu-server/src/webhookSignature.ts`);
      const postSigned = async (bodyText: string, headers: Record<string, string>, hookId = "wf-sig") =>
        fetch(`${hookBase}/api/hooks/${hookId}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: bodyText });
      const sigTs = String(Math.floor(Date.now() / 1000));
      const sigBody = JSON.stringify({ name: "wf.task.completed", payload: { ref: "hook-hmac-1", title: "引擎签名回调" } });
      const signedOk = await postSigned(sigBody, { "x-workflow-timestamp": sigTs, "x-workflow-signature": signWorkflowPayload("wf-sig-secret", sigTs, sigBody) });
      check("hook HMAC（真 serve + rawBody 路由选项）：有效引擎签名 → 201", signedOk.status === 201, await signedOk.json().catch(() => undefined));
      const tamperedBody = sigBody.replace("引擎签名回调", "半路篡改");
      const tampered = await postSigned(tamperedBody, { "x-workflow-timestamp": sigTs, "x-workflow-signature": signWorkflowPayload("wf-sig-secret", sigTs, sigBody) });
      check("hook HMAC：体被篡改 → 401 HOOK_SIGNATURE_INVALID（原始体一个字节都不能差）", tampered.status === 401, tampered.status);
      const staleTs = String(Math.floor(Date.now() / 1000) - 3600);
      const expired = await postSigned(sigBody, { "x-workflow-timestamp": staleTs, "x-workflow-signature": signWorkflowPayload("wf-sig-secret", staleTs, sigBody) });
      check("hook HMAC：时间戳出窗 → 401 HOOK_SIGNATURE_EXPIRED", expired.status === 401, expired.status);
      // 审计：被拒的调用也留痕（401/404 各一条 + 成功两条）；现场新签超管票（口令判定按秒取整，新签 iat 恒新于 updated_at）
      const auditToken = await jwt.sign({ id: "u-alice", username: "alice" });
      const auditRes = await fetch(`${hookBase}/api/logic/audit?limit=50`, { headers: { authorization: `Bearer ${auditToken}` } });
      const auditPayload = (await auditRes.json().catch(() => undefined)) as { entries?: Array<{ command?: string; status?: string; actor?: string; inputSummary?: string }> } | undefined;
      const hookEntries = (auditPayload?.entries ?? []).filter((entry) => entry.command?.startsWith("hook."));
      check(
        "hook 每次调用（含被拒）落审计：actor=hook:<id>、status 区分 ok/rejected",
        hookEntries.length >= 4 && hookEntries.some((entry) => entry.status === "ok") && hookEntries.some((entry) => entry.status === "rejected") && hookEntries.every((entry) => (entry.actor ?? "").startsWith("hook:")),
        hookEntries.slice(0, 4),
      );
      // 对账键入审计（M2①/L17）：引擎信封的 x-workflow-delivery 进 inputSummary
      const withDelivery = await fetch(`${hookBase}/api/hooks/leave-notify`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer pw-hook-token", "x-workflow-delivery": "wf-delivery-abc" },
        body: JSON.stringify({ name: "leave.approved", payload: { ref: "hook-delivery-1" } }),
      });
      check("带 x-workflow-delivery 头的投递照常 201", withDelivery.status === 201, withDelivery.status);
      const auditRes2 = await fetch(`${hookBase}/api/logic/audit?limit=50`, { headers: { authorization: `Bearer ${auditToken}` } });
      const auditPayload2 = (await auditRes2.json().catch(() => undefined)) as { entries?: Array<{ inputSummary?: string }> } | undefined;
      const deliveryEntry = (auditPayload2?.entries ?? []).find((entry) => entry.inputSummary?.includes("delivery=wf-delivery-abc"));
      check("审计 inputSummary 记 delivery（x-workflow-delivery → 对账键）", deliveryEntry !== undefined, auditPayload2?.entries?.slice(0, 3));

      // HS256 缺省（M1/L16 的反面）：JWKS 不发布 = 404，/health 如实自报
      const hsJwks = await get(`${hookBase}/.well-known/jwks.json`);
      check("HS256 缺省：GET /.well-known/jwks.json → 404（不发布等于不存在）", hsJwks.status === 404, hsJwks.status);
      const hsHealth = await get(`${hookBase}/health`);
      const hsHealthJson = JSON.parse(hsHealth.body) as { observability?: { jwtAlg?: string; jwksExposed?: boolean } } | undefined;
      check("/health 自报缺省：jwtAlg=HS256、jwksExposed=false", hsHealthJson?.observability?.jwtAlg === "HS256" && hsHealthJson.observability?.jwksExposed === false, hsHealthJson?.observability);
    } catch (error) {
      check("hook HTTP 守卫断言跑完", false, error instanceof Error ? error.message : String(error));
    } finally {
      hookChild?.kill("SIGKILL");
    }
  }

  // --- RS256/JWKS（M1/L16，workflow-binding.md §10.1-A）：modu 作 IdP 的 HTTP 全链 ---
  {
    const rsPort = portBase + 8;
    const rsDir = path.join(httpTmp, "rs");
    writeProject(rsDir, "password");
    const { generateKeyPairSync } = await import("node:crypto");
    const { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } = await import("jose");
    const { createJwtAuth: rsCreateJwt } = await import(`${root}modu-server/src/jwtAuth.ts`);
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keyDir = path.join(httpTmp, "rs-keys");
    mkdirSync(keyDir, { recursive: true });
    const privFile = path.join(keyDir, "jwt-private.pem");
    const pubFile = path.join(keyDir, "jwt-public.pem");
    writeFileSync(privFile, pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    writeFileSync(pubFile, pair.publicKey.export({ type: "spki", format: "pem" }).toString());
    const issuer = "https://modu.example";
    let rsChild: ReturnType<typeof spawn> | undefined;
    try {
      rsChild = await startServe(rsDir, rsPort, {
        MODU_JWT_PRIVATE_KEY_FILE: privFile,
        MODU_JWT_PUBLIC_KEY_FILE: pubFile,
        MODU_JWT_ISSUER: issuer,
      });
      const rsBase = `http://127.0.0.1:${rsPort}`;
      const jwksRes = await get(`${rsBase}/.well-known/jwks.json`);
      const jwksDoc = JSON.parse(jwksRes.body) as { keys?: Array<{ kty?: string; kid?: string; use?: string; alg?: string }> } | undefined;
      check(
        "RS256 serve：GET /.well-known/jwks.json → 200，含 RSA 公钥 + kid/use/alg",
        jwksRes.status === 200 && jwksDoc?.keys?.[0]?.kty === "RSA" && typeof jwksDoc.keys[0]?.kid === "string" && jwksDoc.keys[0]?.use === "sig" && jwksDoc.keys[0]?.alg === "RS256",
        jwksDoc,
      );
      const rsHealth = await get(`${rsBase}/health`);
      const rsHealthJson = JSON.parse(rsHealth.body) as { observability?: { jwtAlg?: string; jwtIssuer?: string | null; jwksExposed?: boolean } } | undefined;
      check(
        "/health 自报 IdP 姿态：jwtAlg=RS256、jwtIssuer 就位、jwksExposed=true",
        rsHealthJson?.observability?.jwtAlg === "RS256" && rsHealthJson.observability?.jwtIssuer === issuer && rsHealthJson.observability?.jwksExposed === true,
        rsHealthJson?.observability,
      );
      // 引擎视角全链：脚本按同一密钥对自签超管票（RS256 模式下 HS256 票不被认）→ 种口令 → 真登录
      const rsSigner = rsCreateJwt({ privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(), issuer });
      const aliceRs = await rsSigner.sign({ id: "u-alice", username: "alice" });
      const setCred = await put(`${rsBase}/api/system/users/u-alice/credential`, { password: "rs256-login-pass" }, aliceRs);
      check("RS256 serve：RS256 超管票可用（HS256 票在 RS256 模式下不被认——身份只来自可验签的 token）", setCred.status === 200, setCred.json);
      const login = await post(`${rsBase}/api/auth/login`, { username: "alice", password: "rs256-login-pass" });
      const loginToken = (login.json as { token?: string }).token ?? "";
      check("RS256 serve：真实登录 → 200 + token", login.status === 200 && loginToken !== "", login.json);
      const header = decodeProtectedHeader(loginToken) as { alg?: string; kid?: string };
      const remoteJwks = createRemoteJWKSet(new URL(`${rsBase}/.well-known/jwks.json`));
      const engineView = await jwtVerify(loginToken, remoteJwks, { issuer });
      check(
        "引擎视角全链：createRemoteJWKSet(AUTH_JWKS_URL 真拉取) + AUTH_ISSUER 验 serve 签发的 token 通过（alg=RS256）",
        engineView.payload.sub === "u-alice" && header.alg === "RS256",
        { header, sub: engineView.payload.sub },
      );
      const wrongIssuer = await jwtVerify(loginToken, remoteJwks, { issuer: "https://other.example" }).then(
        () => false,
        () => true,
      );
      check("引擎视角：AUTH_ISSUER 不一致 → 拒（逐字相等是双侧对称约束）", wrongIssuer);
    } catch (error) {
      check("RS256 HTTP 守卫断言跑完", false, error instanceof Error ? error.message : String(error));
    } finally {
      rsChild?.kill("SIGKILL");
    }
  }

  // --- 首启口令种子 CLI（L21，shop README 缺口 G9 的收口）：seed-example-credentials.ts 真跑 ---
  //     死锁形态：设口令的唯一管理端点要求已登录，而首个账号没口令就登不进。CLI 用与端点
  //     同一个 AuthCredentialStore.setPassword 补上这一步。断言：无锁可种、锁被持时拒、
  //     种完真登录通、错口令仍拒（种的是真凭据，不是绕过登录的后门）。
  {
    const seedPort = portBase + 9;
    const seedDir = path.join(httpTmp, "seed-cli");
    writeProject(seedDir, "password");
    const runSeed = (args: string[]) =>
      new Promise<{ code: number; out: string }>((resolve) => {
        const child = spawn(process.execPath, ["--no-warnings", path.join(root, "scripts", "seed-example-credentials.ts"), ...args], {
          env: { ...process.env },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (chunk) => { out += String(chunk); });
        child.stderr.on("data", (chunk) => { out += String(chunk); });
        child.on("exit", (code) => resolve({ code: code ?? -1, out }));
      });
    const seeded = await runSeed(["--project", seedDir, "--password", "seed-cli-pass"]);
    check(
      "seed CLI：无锁时可种（exit 0，iam.json 逐用户写入骨架库，口令不回显）",
      seeded.code === 0 && seeded.out.includes("alice") && seeded.out.includes("bob") && !seeded.out.includes("seed-cli-pass"),
      seeded.out,
    );
    const shortPw = await runSeed(["--project", seedDir, "--password", "123"]);
    check("seed CLI：口令过短拒绝（至少 6 位，exit 非零）", shortPw.code !== 0, shortPw.out);
    let seedChild: ReturnType<typeof spawn> | undefined;
    try {
      seedChild = await startServe(seedDir, seedPort);
      const locked = await runSeed(["--project", seedDir, "--password", "another-pass"]);
      check(
        "seed CLI：serve 持数据目录锁时拒绝运行（PGlite 单写者，硬开会同目录双实例互踩）",
        locked.code !== 0 && locked.out.includes("数据目录被占用"),
        locked.out,
      );
      const base = `http://127.0.0.1:${seedPort}`;
      const login = await post(`${base}/api/auth/login`, { username: "alice", password: "seed-cli-pass" });
      check("seed CLI：种完的口令可真登录（与 PUT credential 端点同一 AuthCredentialStore）", login.status === 200, login.json);
      const wrong = await post(`${base}/api/auth/login`, { username: "alice", password: "wrong-pass" });
      check("seed CLI：错口令仍 401（种的是真凭据，不是绕过登录的后门）", wrong.status === 401, wrong.status);
    } catch (error) {
      check("seed CLI 断言跑完", false, error instanceof Error ? error.message : String(error));
    } finally {
      seedChild?.kill("SIGKILL");
    }
  }

  // --- none 档位：匿名语义（整个部署都是匿名形态，管理面放行）+ OIDC 正例（假 IdP 已在本机起来） ---
  const noneDir = path.join(httpTmp, "none");
  writeProject(noneDir, "none");
  const nonePort = portBase + 1;
  let noneChild: ReturnType<typeof spawn> | undefined;
  try {
    noneChild = await startServe(noneDir, nonePort, { MODU_OIDC_ISSUER: OIDC_ISSUER });
    const base = `http://127.0.0.1:${nonePort}`;
    check("none 档：匿名 GET /api/logic/audit → 200（档位语义一致）", (await get(`${base}/api/logic/audit`)).status === 200);
    check("none 档：匿名 POST 公共命令 → ok", (await post(`${base}/api/cmd/http.public`, { input: { k: "1" } })).status === 200);
    const anonUp = await post(`${base}/api/attachments`, { filename: "a.txt", contentBase64: Buffer.from("x").toString("base64") });
    check("none 档：匿名上传附件放行（部署限本机回环）", anonUp.status === 200, anonUp.json);

    /*
     * OIDC 正例（v2.11 之外的 SSO 通道，此前零断言）：真 RS256 + 真 JWKS 拉取，
     * 断言的是「验签通过之后**仍要**在 IAM 里 provisioning」——SSO 不自动建号。
     */
    const idToken = await signIdToken({ sub: "u-bob", preferred_username: "bob" });
    const oidc = await post(`${base}/api/auth/oidc`, { id_token: idToken });
    const oidcJson = oidc.json as { token?: string; user?: { id?: string } };
    check("OIDC 正例：id_token 验签 + IAM 命中 → 200 + token", oidc.status === 200 && typeof oidcJson.token === "string", oidc.json);
    check("OIDC 换的 token 就是同一把密钥的形态（可用于管理面）", (await get(`${base}/api/logic/audit`, oidcJson.token ?? "")).status === 200);
    const stranger = await post(`${base}/api/auth/oidc`, { id_token: await signIdToken({ sub: "u-ghost", preferred_username: "ghost" }) });
    check("OIDC：IdP 认了但 IAM 没这个人 → 403 不 provisioning（SSO 不自动建号）", stranger.status === 403, stranger.json);
    const foreignIssuer = await post(`${base}/api/auth/oidc`, { id_token: await signIdToken({ sub: "u-bob" }, "http://127.0.0.1:1/other-issuer") });
    check("OIDC：issuer 不匹配 → 401 验签失败", foreignIssuer.status === 401, foreignIssuer.json);
    const forged = await new SignIdToken({ preferred_username: "bob" })
      .setProtectedHeader({ alg: "RS256", kid: "gate-key" })
      .setIssuer(OIDC_ISSUER)
      .setSubject("u-bob")
      .setIssuedAt()
      .setExpirationTime("120s")
      .sign((await generateKeyPair("RS256", { extractable: true })).privateKey);
    check("OIDC：冒用同一 kid 但私钥不对 → 401（远程 JWKS 公钥才是准）", (await post(`${base}/api/auth/oidc`, { id_token: forged })).status === 401);
    const unitVerified = await createJwtAuth({ secret: SECRET, oidcIssuer: OIDC_ISSUER }).verifyOidc(idToken);
    check("verifyOidc 单元层命中（username 走 preferred_username 映射）", unitVerified?.sub === "u-bob" && unitVerified.username === "bob", unitVerified);
  } catch (error) {
    check("none 档 serve 起服并跑完守卫断言", false, error instanceof Error ? error.message : String(error));
  } finally {
    noneChild?.kill("SIGKILL");
  }

  await idpServer.close();

  rmSync(httpTmp, { recursive: true, force: true });
}

// ---- IAM 只读目录：modu_iam.user / modu_iam.org（页面 Picker 的数据源）----
{
  const { DataProxy } = await import(`${root}modu-server/src/dataProxy.ts`);
  const { createIamFileLoader } = await import(`${root}modu-server/src/iamFile.ts`);
  const dir = makeProject(
    iamFixture({
      users: [
        { id: "u1", username: "alice", nickname: "爱丽丝", orgId: "o1", status: "active" },
        { id: "u2", username: "bob", nickname: "鲍勃", orgId: "o1", status: "active" },
      ],
      rolePermissions: [
        { roleId: "r1", permission: "modu.iam.user.read", dataScope: "tenant" },
        { roleId: "r1", permission: "modu.iam.org.read", dataScope: "tenant" },
      ],
    }),
  );
  const loader = createIamFileLoader(dir);
  const authorizer = {
    allow: async (code: string, actor: string) => actor === "alice" && (code === "modu.iam.user.read" || code === "modu.iam.org.read"),
    resourceAllowed: () => true,
    scopeConditions: () => [],
    fieldPolicyFor: () => "read",
    hiddenFieldsOf: () => [],
  };
  const proxy = new DataProxy({
    projectDir: dir,
    authorizer: authorizer as never,
    store: { writeDataAccessLog: async () => {} } as never,
    iam: loader,
  });
  const read = await proxy.read("alice", "modu_iam", "modu_iam.user", new URLSearchParams({ username: "ilike.%ali%", range: "[0,9]" }));
  check(
    "IAM 目录：只读资源按权限返回 + 过滤/范围生效",
    read.statusCode === 200 && read.rows?.length === 1 && String((read.rows?.[0] as { username?: string })?.username) === "alice",
    read,
  );
  check(
    "IAM 目录：字段白名单（passwordHash/email/mobile 不进响应）",
    !JSON.stringify(read.rows).includes("passwordHash") &&
      !JSON.stringify(read.rows).includes("email") &&
      !JSON.stringify(read.rows).includes("mobile"),
    read.rows,
  );
  check("IAM 目录：组织资源可读", (await proxy.read("alice", "modu_iam", "modu_iam.org", new URLSearchParams())).statusCode === 200);
  let denied = false;
  try {
    await proxy.read("nobody", "modu_iam", "modu_iam.user", new URLSearchParams());
  } catch (error) {
    denied = (error as { statusCode?: number }).statusCode === 403;
  }
  check("IAM 目录：无权限 → 403（不静默给全量）", denied);
}

rmSync(tmp, { recursive: true, force: true });
rmSync(tmp, { recursive: true, force: true });

console.log(`\n系统管理端点 / IAM：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const failure of failures) console.log(`  - ${failure}`);
  process.exit(1);
}
assert.ok(true);
