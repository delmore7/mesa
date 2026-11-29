#!/usr/bin/env node
/**
 * Baseline secret scan for tracked files.
 *
 * Not a replacement for gitleaks/trufflehog: it catches high-confidence token and private-key
 * patterns plus tracked `.env` files. Low-entropy/test fixtures are skipped via the allow list.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "buffer" })
  .toString("utf8")
  .split("\0")
  .filter(Boolean);
const skip = /(^|\/)(node_modules|\.git|dist|dist-community|\.modu\/\.data)\//;
const binary = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tar|wasm|node|so|dylib|dll|exe|woff2?|ttf|otf|mp4|mp3|wav)$/i;
const rules = [
  { id: "private-key", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { id: "github-token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/ },
  { id: "github-pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { id: "openai-key", re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/ },
  { id: "aws-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: "google-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "assigned-secret", re: /\b(?:password|passwd|secret|token|api[_-]?key)\b\s*[:=]\s*["'][^"']{20,}["']/i },
];
const allow = /(example|sample|dummy|placeholder|changeme|change-me|test-only|fake|redacted|x{8,}|\*{4,}|<[^>]+>)/i;
const allowLine = /secret-scan:\s*allow/;
const findings = [];
for (const file of files) {
  if (skip.test(file) || binary.test(file)) continue;
  // 模板文件（.env.example）不是凭据：只保留真正的 .env 检出（vendored 上游模板同理）
  if (/(^|\/)\.env\.example$/.test(file)) continue;
  if (/(^|\/)\.env(\.|$)/.test(file)) {
    findings.push({ file, line: 1, rule: "env-file", excerpt: file });
    continue;
  }
  let text;
  try {
    text = readFileSync(path.join(root, file), "utf8");
  } catch {
    continue;
  }
  if (text.length > 2_000_000) continue;
  text.split("\n").forEach((line, index) => {
    if (allow.test(line) || allowLine.test(line)) return;
    for (const rule of rules) {
      if (rule.re.test(line)) {
        findings.push({ file, line: index + 1, rule: rule.id, excerpt: line.trim().slice(0, 80) });
      }
    }
  });
}
if (findings.length > 0) {
  console.error(`✗ secret scan: ${findings.length} finding(s)`);
  for (const finding of findings) console.error(`  ${finding.file}:${finding.line} [${finding.rule}] ${finding.excerpt}`);
  process.exit(1);
}
console.log(`✓ secret scan: ${files.length} tracked files, no high-confidence secrets`);
