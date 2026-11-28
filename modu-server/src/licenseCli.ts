/**
 * `modu license verify|show`：离线校验 Ed25519 license（不启动服务）。
 *
 * 公钥优先级：--public-key / --public-key-file > MODU_LICENSE_PUBLIC_KEY[_FILE]。
 * 与 server 启动期使用同一份 contracts 实现；退出码 0 有效、1 无效、2 用法错误。
 */
import { readFileSync } from "node:fs";
import { parseLicensePayload, verifyLicense } from "@modu/core/license/verify.ts";

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

export async function runLicense(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (sub !== "verify" && sub !== "show") {
    console.error("用法：modu license verify|show <license 文件> [--public-key <base64>] [--public-key-file <文件>] [--now <RFC3339>] [--json]");
    return 2;
  }

  const json = argv.includes("--json");
  const now = flag(argv, "--now") ?? new Date().toISOString();
  const positional: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") continue;
    if (arg === "--public-key" || arg === "--public-key-file" || arg === "--now") {
      index += 1;
      continue;
    }
    if (!arg.startsWith("--")) positional.push(arg);
  }
  const file = positional[0];
  if (!file) {
    console.error("✗ 缺少 license 文件");
    return 2;
  }

  let publicKey = flag(argv, "--public-key") ?? process.env.MODU_LICENSE_PUBLIC_KEY ?? "";
  if (!publicKey) {
    const keyFile = flag(argv, "--public-key-file") ?? process.env.MODU_LICENSE_PUBLIC_KEY_FILE;
    if (keyFile) publicKey = readFileSync(keyFile, "utf8").trim();
  }
  if (!publicKey) {
    console.error("✗ 缺少公钥：--public-key / --public-key-file / MODU_LICENSE_PUBLIC_KEY[_FILE]");
    return 2;
  }

  const license = readFileSync(file, "utf8").trim();
  const check = verifyLicense(license, publicKey, now);
  const payload = check.ok ? parseLicensePayload(check.payload) : undefined;
  if (json) {
    console.log(
      JSON.stringify(
        check.ok
          ? {
              ok: true,
              customer: payload?.customer,
              issuedAt: payload?.issuedAt,
              expiresAt: payload?.expiresAt,
              features: payload?.features,
              limits: payload?.limits,
            }
          : { ok: false, reason: check.reason },
        null,
        2,
      ),
    );
  } else if (check.ok) {
    console.log(`✓ license 有效（${payload?.customer ?? "?"}）`);
    if (payload?.expiresAt) console.log(`  expiresAt: ${payload.expiresAt}`);
    if (payload?.limits) console.log(`  limits: ${JSON.stringify(payload.limits)}`);
  } else {
    console.error(`✗ license 无效：${check.reason}`);
  }
  return check.ok ? 0 : 1;
}
