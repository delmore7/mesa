#!/usr/bin/env node
/**
 * license 严格模式验收（P5，按需）：Ed25519 有效 license 放行；无效/过期在 MODU_LICENSE_STRICT=1 下拒绝启动。
 */
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-license-"));
const projectDir = path.join(tmp, "demo");
const licenseFile = path.join(tmp, "demo.license");
let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 400)}`}`); }
}
function run(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { output += chunk.toString(); });
    child.on("close", (code) => resolve({ code, output }));
  });
}
async function freePort() {
  return await new Promise((resolve, reject) => {
    const socket = createServer();
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      const port = typeof address === "object" && address ? address.port : 0;
      socket.close(() => resolve(port));
    });
    socket.on("error", reject);
  });
}
function startServer(port, env) {
  return spawn(process.execPath, [path.join(root, "modu-server", "src", "cli.ts"), "serve", "--project", projectDir], {
    cwd: root,
    env: { ...process.env, ...env, VITE_PORT_SERVER: String(port), MODU_SCHEDULER_LOCK: "off" },
    stdio: ["ignore", "pipe", "pipe"],
  });
}
async function waitHealth(base, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) });
      if (response.ok) return await response.json();
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return undefined;
}

try {
  console.log("license strict v1");
  await run([path.join(root, "scripts/modu.mjs"), "new", projectDir, "--id", "demo", "--title", "Demo"]);
  const native = await import("@modu/native");
  const keys = native.licenseKeypairGenerate();
  const valid = native.licenseSign(JSON.stringify({ customer: "clean-room", issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() }), keys.privateKey);
  writeFileSync(licenseFile, valid);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = { MODU_LICENSE_FILE: licenseFile, MODU_LICENSE_PUBLIC_KEY: keys.publicKey, MODU_LICENSE_STRICT: "1", MODU_JWT_SECRET: "license-test" };
  const server = startServer(port, env);
  let logs = "";
  server.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  server.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const health = await waitHealth(base);
  check("有效 license + STRICT：服务启动", health?.ok === true, { health, logs: logs.slice(-300) });
  check("启动日志报告 license 客户", logs.includes("license 有效") && logs.includes("clean-room"), logs.slice(-300));
  server.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (!server.killed) server.kill("SIGKILL");

  // 安装位：install → 不带参数 verify → status → 覆盖保护 → uninstall
  {
    const cli = path.join(root, "modu-server", "src", "cli.ts");
    const installDir = path.join(tmp, "license-home");
    const installEnv = { MODU_LICENSE_DIR: installDir };
    const mlic = path.join(tmp, "clean-room.mlic");
    writeFileSync(mlic, JSON.stringify({ schema: "mesa-license/1", license: valid, publicKey: keys.publicKey }));
    const install = await run([cli, "license", "install", mlic, "--json"], installEnv);
    check("license install：写入安装位", install.code === 0 && existsSync(path.join(installDir, "license.txt")), install.output.slice(0, 300));

    const noArg = await run([cli, "license", "verify", "--json"], installEnv);
    check("license verify 不带参数：读安装位并有效", noArg.code === 0 && JSON.parse(noArg.output).customer === "clean-room", noArg.output.slice(0, 300));

    const status = await run([cli, "license", "status", "--json"], installEnv);
    const statusJson = (() => { try { return JSON.parse(status.output); } catch { return undefined; } })();
    check("license status：已安装且有效", status.code === 0 && statusJson?.installed === true && statusJson?.ok === true, status.output.slice(0, 300));

    // 另一张 license 不带 --force 必须被拒，且不破坏已装的那张
    const other = native.licenseSign(JSON.stringify({ customer: "other", issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() }), keys.privateKey);
    const otherMlic = path.join(tmp, "other.mlic");
    writeFileSync(otherMlic, JSON.stringify({ schema: "mesa-license/1", license: other, publicKey: keys.publicKey }));
    const refused = await run([cli, "license", "install", otherMlic], installEnv);
    const stillMine = await run([cli, "license", "verify", "--json"], installEnv);
    check("换一张不带 --force：拒绝覆盖且原 license 完好", refused.code === 1 && JSON.parse(stillMine.output).customer === "clean-room", `${refused.output}${stillMine.output}`.slice(0, 400));

    const forced = await run([cli, "license", "install", otherMlic, "--force"], installEnv);
    check("--force：允许覆盖", forced.code === 0, forced.output.slice(0, 300));

    const removed = await run([cli, "license", "uninstall"], installEnv);
    const gone = await run([cli, "license", "status"], installEnv);
    check("uninstall：删干净且 status 报未安装", removed.code === 0 && gone.code === 1 && !existsSync(path.join(installDir, "license.txt")), `${removed.output}${gone.output}`.slice(0, 300));
  }

  // ---- M1（license-verification-service.md）：时间锚 / 吊销 / 轮换 / sync ----
  {
    const cli = path.join(root, "modu-server", "src", "cli.ts");
    const native2 = native; // 与外层同一 native 实例
    const keys2 = native2.licenseKeypairGenerate(); // 轮换后的签发钥
    const iso = (t) => new Date(t).toISOString();
    const now0 = Date.now();
    const serial = "clean-room-2026-001";
    const makeLicense = (payload, privateKey = keys.privateKey) => native2.licenseSign(JSON.stringify(payload), privateKey);
    /** 对 canonical 对象签名，返回 b64 签名段（与 trust.ts 的固定键序对拍）。 */
    const signSig = (canonicalObj, privateKey = keys.privateKey) => native2.licenseSign(JSON.stringify(canonicalObj), privateKey).split(".")[1];
    const makeRevocation = (fields, privateKey = keys.privateKey) =>
      JSON.stringify({ schema: "mesa-revocation/1", ...fields, sig: signSig({ schema: "mesa-revocation/1", ...fields }, privateKey) });
    const makeRotation = (fields, privateKey = keys.privateKey) =>
      JSON.stringify({ schema: "mesa-key-rotation/1", ...fields, sig: signSig({ schema: "mesa-key-rotation/1", ...fields }, privateKey) });
    const install = async (dir, license, opts = {}) => {
      const mlic = path.join(tmp, `m-${path.basename(dir)}.mlic`);
      writeFileSync(mlic, JSON.stringify({ schema: "mesa-license/1", license, publicKey: keys.publicKey }));
      return await run([cli, "license", "install", mlic, ...(opts.force ? ["--force"] : []), "--json"], { MODU_LICENSE_DIR: dir });
    };

    // 基础：带 serial 的有效 license 装入独立安装位
    const dirA = path.join(tmp, "m1-a");
    const good = makeLicense({ customer: "clean-room", serial, issuedAt: iso(now0 - 60_000), expiresAt: iso(now0 + 3_600_000), graceDays: 30 });
    const installA = await install(dirA, good);
    check("M1 基础：带 serial 的 license 装入", installA.code === 0, installA.output.slice(0, 300));

    // ② 时间锚：license 过期后拨回时钟不能复活（effectiveNow = max(--now, lastSeenAt)）
    {
      const dirAnchor = path.join(tmp, "m1-anchor");
      const shortLived = makeLicense({ customer: "clean-room", serial, issuedAt: iso(now0), expiresAt: iso(now0 + 60_000) });
      const setup = await install(dirAnchor, shortLived);
      const firstOk = await run([cli, "license", "verify", "--json"], { MODU_LICENSE_DIR: dirAnchor });
      // 安装位里换成「一个月前就过期」的同钥 license（绕过 install 验签，模拟 license 到期后的安装位）
      const expired = makeLicense({ customer: "clean-room", serial, issuedAt: iso(now0 - 40 * 86_400_000), expiresAt: iso(now0 - 30 * 86_400_000) });
      writeFileSync(path.join(dirAnchor, "license.txt"), `${expired}\n`);
      const rewind = await run([cli, "license", "verify", "--now", iso(now0 - 20 * 86_400_000), "--json"], { MODU_LICENSE_DIR: dirAnchor });
      check("时间锚：过期 license 拨回时钟仍拒", setup.code === 0 && firstOk.code === 0 && rewind.code === 1, rewind.output.slice(0, 200));
      const rewindJson = (() => { try { return JSON.parse(rewind.output); } catch { return undefined; } })();
      check("时间锚：拒的原因是过期而非其他", rewindJson?.reason?.includes("已过期") === true, rewind.output.slice(0, 200));
    }

    // ③ 吊销命中：serial 在签名清单里 → LICENSE_REVOKED（fail-closed）
    {
      const dirR = path.join(tmp, "m1-revoke");
      await install(dirR, good);
      const list = makeRevocation({ issuedAt: iso(now0), expiresAt: iso(now0 + 7 * 86_400_000), revoked: [serial, "other-2026-001"] });
      writeFileSync(path.join(dirR, "revocation.json"), `${list}\n`);
      const revoked = await run([cli, "license", "verify", "--json"], { MODU_LICENSE_DIR: dirR });
      const revokedJson = (() => { try { return JSON.parse(revoked.output); } catch { return undefined; } })();
      check("吊销命中：verify 报 LICENSE_REVOKED", revoked.code === 1 && revokedJson?.reason?.includes("LICENSE_REVOKED") === true, revoked.output.slice(0, 250));
    }

    // ④ 清单过期不阻断：超过 expiresAt 但宽限期内 → 放行 + stale 警告（同步 fail-open）
    {
      const dirS = path.join(tmp, "m1-stale");
      await install(dirS, good);
      const staleList = makeRevocation({ issuedAt: iso(now0 - 40 * 86_400_000), expiresAt: iso(now0 - 20 * 86_400_000), revoked: ["someone-else-2026-001"] });
      writeFileSync(path.join(dirS, "revocation.json"), `${staleList}\n`);
      const stale = await run([cli, "license", "verify", "--json"], { MODU_LICENSE_DIR: dirS });
      const staleJson = (() => { try { return JSON.parse(stale.output); } catch { return undefined; } })();
      check(
        "清单过期不阻断：放行且报 stale 警告",
        stale.code === 0 && staleJson?.ok === true && JSON.stringify(staleJson?.warnings ?? []).includes("吊销清单已过期"),
        stale.output.slice(0, 300),
      );
    }

    // ⑤ 社区形态（无内置主钥）行为不变：显式公钥 + 无清单无凭证 → 有效
    {
      const bare = makeLicense({ customer: "bare", issuedAt: iso(now0), expiresAt: iso(now0 + 3_600_000) });
      const bareFile = path.join(tmp, "bare.license");
      writeFileSync(bareFile, bare);
      const explicit = await run([cli, "license", "verify", bareFile, "--public-key", keys.publicKey, "--json"], {});
      check("社区形态：显式公钥验签路径不变", explicit.code === 0 && JSON.parse(explicit.output).customer === "bare", explicit.output.slice(0, 200));
    }

    // ⑥ 假凭证拒：错误钥签的 rotation.json → overlay 不生效，原钥 license 照常有效 + 警告
    {
      const dirF = path.join(tmp, "m1-fake-rot");
      await install(dirF, good);
      const fakeRotation = makeRotation({ newPublicKey: keys2.publicKey, effectiveAt: iso(now0 - 60_000), retireAt: iso(now0 + 86_400_000) }, keys2.privateKey);
      writeFileSync(path.join(dirF, "rotation.json"), `${fakeRotation}\n`);
      const still = await run([cli, "license", "verify", "--json"], { MODU_LICENSE_DIR: dirF });
      const stillJson = (() => { try { return JSON.parse(still.output); } catch { return undefined; } })();
      check(
        "假凭证：overlay 不生效且原 license 仍有效",
        still.code === 0 && stillJson?.ok === true && JSON.stringify(stillJson?.warnings ?? []).includes("轮换凭证无效"),
        still.output.slice(0, 300),
      );
    }

    // ⑦⑧ 轮换凭证：retireAt 已过 → 主钥逻辑退役；拨回时钟推不迟 retireAt（锚兜底）
    {
      const dirRot = path.join(tmp, "m1-rotation");
      const oldKeyed = makeLicense({ customer: "clean-room", serial, issuedAt: iso(now0), expiresAt: iso(now0 + 3_600_000) }, keys.privateKey);
      const newKeyed = makeLicense({ customer: "clean-room", serial, issuedAt: iso(now0), expiresAt: iso(now0 + 3_600_000) }, keys2.privateKey);
      await install(dirRot, oldKeyed);
      const rotation = makeRotation({ newPublicKey: keys2.publicKey, effectiveAt: iso(now0 - 86_400_000), retireAt: iso(now0 - 60_000) });
      writeFileSync(path.join(dirRot, "rotation.json"), `${rotation}\n`);

      const oldNow = await run([cli, "license", "verify", "--json"], { MODU_LICENSE_DIR: dirRot });
      const oldNowJson = (() => { try { return JSON.parse(oldNow.output); } catch { return undefined; } })();
      check("retireAt 后：旧钥（主钥）签的 license 拒", oldNow.code === 1 && oldNowJson?.reason?.includes("签名验证失败"), oldNow.output.slice(0, 250));

      // 新钥签的换进安装位（直接写文件，绕过 install 的主钥路径，专注验签集合）
      writeFileSync(path.join(dirRot, "license.txt"), `${newKeyed}\n`);
      const newNow = await run([cli, "license", "verify", "--json"], { MODU_LICENSE_DIR: dirRot });
      check("retireAt 后：新钥签的 license 过", newNow.code === 0, newNow.output.slice(0, 250));

      // 拨回 retireAt 之前很久：effectiveNow = max(拨回, lastSeenAt 锚) ≥ 锚 > retireAt → 主钥仍退役
      writeFileSync(path.join(dirRot, "license.txt"), `${oldKeyed}\n`);
      const rewound = await run([cli, "license", "verify", "--now", iso(now0 - 10 * 86_400_000), "--json"], { MODU_LICENSE_DIR: dirRot });
      check("拨回时钟推不迟 retireAt：旧钥仍拒", rewound.code === 1, rewound.output.slice(0, 250));
    }

    // ⑨ 无 --file 注入路径：sync 不接受文件参数；install 不写 rotation.json
    {
      const noFile = await run([cli, "license", "sync", "/tmp/not-allowed.json", "--url", "http://127.0.0.1:1"], {});
      const flagFile = await run([cli, "license", "sync", "--file", "/tmp/not-allowed.json"], {});
      const dirN = path.join(tmp, "m1-no-inject");
      await install(dirN, good);
      check(
        "无 --file 注入路径：sync 拒绝文件参数",
        noFile.code === 2 && noFile.output.includes("不接受文件参数") && flagFile.code === 2,
        `${noFile.output.slice(0, 150)}\n${flagFile.output.slice(0, 150)}`,
      );
      check("install 不写 rotation.json（凭证只认 sync）", !existsSync(path.join(dirN, "rotation.json")), dirN);
    }

    // ① 发行版忽略外部公钥 + 假凭证白盒（contracts 纯函数层）
    {
      const script = `
        const t = await import(${JSON.stringify(path.join(root, "packages/contracts/src/license/trust.ts"))});
        const embedded = ${JSON.stringify(keys.publicKey)};
        const set = t.resolveVerifierKeys({ embedded, external: "AAAA", installed: "BBBB", rotationText: undefined, nowIso: ${JSON.stringify(iso(now0))} });
        if (set.keys.length !== 1 || set.keys[0] !== embedded || set.ignoredExternal.length !== 2) throw new Error("发行版未锁死: " + JSON.stringify(set));
        const community = t.resolveVerifierKeys({ external: "AAAA", installed: "BBBB", rotationText: undefined, nowIso: ${JSON.stringify(iso(now0))} });
        if (community.keys.length !== 1 || community.keys[0] !== "AAAA") throw new Error("社区形态优先级变了: " + JSON.stringify(community));
        const fake = ${JSON.stringify(makeRotation({ newPublicKey: keys2.publicKey, effectiveAt: iso(now0 - 60_000), retireAt: iso(now0 + 86_400_000) }, keys2.privateKey))};
        const fakeCheck = t.verifyKeyRotation(fake, ${JSON.stringify(keys.publicKey)}, ${JSON.stringify(iso(now0))});
        if (fakeCheck.ok) throw new Error("假凭证未被拒绝");
        const badList = ${JSON.stringify(makeRevocation({ issuedAt: iso(now0), expiresAt: iso(now0 + 86_400_000), revoked: [serial] }, keys2.privateKey))};
        const badListCheck = t.verifyRevocationList(badList, [${JSON.stringify(keys.publicKey)}], ${JSON.stringify(iso(now0))});
        if (badListCheck.ok) throw new Error("假清单未被拒绝");
        console.log(JSON.stringify({ ok: true }));
      `;
      const white = await run(["--input-type=module", "-e", script], {});
      check("发行版锁公钥 + 假凭证/假清单白盒", white.code === 0 && white.output.includes("\"ok\":true"), white.output.slice(0, 400));
    }

    // sync e2e：本地模拟验签服务（三端点）→ 落盘 → 吊销生效 → serverTime 推进锚
    {
      const dirE = path.join(tmp, "m1-sync");
      await install(dirE, good);
      const syncPort = await freePort();
      const freshList = makeRevocation({ issuedAt: iso(now0), expiresAt: iso(now0 + 7 * 86_400_000), revoked: [serial] });
      const fakeList = makeRevocation({ issuedAt: iso(now0), expiresAt: iso(now0 + 7 * 86_400_000), revoked: [serial] }, keys2.privateKey);
      let mode = "good";
      const syncServer = createHttpServer((req, res) => {
        if (req.url === "/v1/revocations") {
          res.setHeader("content-type", "application/json");
          res.end(mode === "good" ? freshList : fakeList);
        } else if (req.url === "/v1/rotation") {
          res.statusCode = 404;
          res.end("not found");
        } else if (req.url === "/v1/status") {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true, serverTime: iso(now0 + 3_600_000), listVersion: 1 }));
        } else {
          res.statusCode = 404;
          res.end();
        }
      });
      await new Promise((resolve) => syncServer.listen(syncPort, "127.0.0.1", resolve));
      const syncUrl = `http://127.0.0.1:${syncPort}`;

      const synced = await run([cli, "license", "sync", "--url", syncUrl, "--json"], { MODU_LICENSE_DIR: dirE });
      const syncedJson = (() => { try { return JSON.parse(synced.output); } catch { return undefined; } })();
      check(
        "sync e2e：清单落盘 + serverTime 推进锚",
        synced.code === 0 && syncedJson?.ok === true && existsSync(path.join(dirE, "revocation.json"))
          && syncedJson?.lastSeenAt === iso(now0 + 3_600_000),
        synced.output.slice(0, 400),
      );

      const after = await run([cli, "license", "verify", "--json"], { MODU_LICENSE_DIR: dirE });
      const afterJson = (() => { try { return JSON.parse(after.output); } catch { return undefined; } })();
      check("sync e2e：吊销清单生效（verify 报 REVOKED）", after.code === 1 && afterJson?.reason?.includes("LICENSE_REVOKED"), after.output.slice(0, 250));

      // 假清单（错误钥签）：不落盘、不破坏已装清单、不阻断
      mode = "fake";
      const dirFake = path.join(tmp, "m1-sync-fake");
      await install(dirFake, good);
      const fakeSync = await run([cli, "license", "sync", "--url", syncUrl, "--json"], { MODU_LICENSE_DIR: dirFake });
      const fakeVerify = await run([cli, "license", "verify", "--json"], { MODU_LICENSE_DIR: dirFake });
      check(
        "sync e2e：假清单不落盘且不阻断",
        !existsSync(path.join(dirFake, "revocation.json")) && fakeVerify.code === 0 && JSON.stringify(fakeSync.output).includes("无效"),
        `${fakeSync.output.slice(0, 250)}\n${fakeVerify.output.slice(0, 120)}`,
      );

      // 不可达：exit 1 + fail-open 文案（本地验签不受影响）
      const unreachable = await run([cli, "license", "sync", "--url", "http://127.0.0.1:1", "--json"], { MODU_LICENSE_DIR: dirFake });
      check("sync 不可达：exit 1 且声明本地验签不受影响", unreachable.code === 1 && unreachable.output.includes("本地验签不受影响"), unreachable.output.slice(0, 200));

      syncServer.close();
    }
  }

  writeFileSync(licenseFile, "not-a-license");
  const badPort = await freePort();
  const bad = startServer(badPort, { ...env });
  let badLogs = "";
  bad.stdout.on("data", (chunk) => { badLogs += chunk.toString(); });
  bad.stderr.on("data", (chunk) => { badLogs += chunk.toString(); });
  const code = await new Promise((resolve) => { bad.on("close", resolve); setTimeout(() => { bad.kill("SIGKILL"); resolve(-1); }, 8_000); });
  check("无效 license + STRICT：拒绝启动", code !== 0 && badLogs.includes("license 无效"), { code, logs: badLogs.slice(-400) });
} catch (error) {
  failed += 1;
  console.error(`✗ license strict 失败：${error instanceof Error ? error.message : String(error)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nlicense strict v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) process.exit(1);
