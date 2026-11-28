import { mkdir } from "node:fs/promises";
import { SignJWT } from "jose";
import { chromium } from "playwright";

const baseUrl = process.env.WORKBENCH_URL ?? "http://localhost:5175";
const h5Url = process.env.WORKBENCH_H5_URL ?? "http://localhost:5185";
const apiBase = process.env.VITE_API_BASE ?? "http://localhost:8090";
const outDir = new URL("../docs/screenshots/", import.meta.url);
const tenantId =
  process.env.DEMO_TENANT_ID ?? "11111111-1111-7111-8111-111111111111";
const userId = "10000000-0000-7000-8000-000000000001";
const secret = new TextEncoder().encode(
  process.env.AUTH_DEV_SECRET ?? "dev-only-secret-change-me",
);

const token = await new SignJWT({ tid: tenantId })
  .setProtectedHeader({ alg: "HS256", typ: "JWT" })
  .setSubject(userId)
  .setIssuedAt()
  .setExpirationTime("1h")
  .sign(secret);

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM || undefined,
});

async function context(width, height, mobile = false) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: mobile ? 2 : 1,
    isMobile: mobile,
    hasTouch: mobile,
  });
  await ctx.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    ["workflow.token", token],
  );
  return ctx;
}

const desktop = await context(1440, 900);
const page = await desktop.newPage();
await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
await page.getByRole("button", { name: /我发起的/ }).click();
await page.waitForTimeout(900);
await page.screenshot({ path: new URL("desktop-home.png", outDir).pathname });
// Prefer an expense instance so the screenshot exercises dictionary and
// person label resolution instead of a generic form.
let detailRow = page.locator(".row__link").filter({ hasText: "费用报销审批" }).first();
if (!(await detailRow.count())) detailRow = page.locator(".row__link").first();
if (await detailRow.count()) {
  await detailRow.click();
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(900);
  await page.screenshot({ path: new URL("instance-detail.png", outDir).pathname });
}
await desktop.close();

const mobile = await context(390, 844, true);
const mobilePage = await mobile.newPage();
await mobilePage.goto(`${h5Url}/home/initiated`, { waitUntil: "networkidle" });
await mobilePage.waitForTimeout(900);
await mobilePage.screenshot({ path: new URL("mobile-home.png", outDir).pathname });
await mobile.close();

await browser.close();
console.log(`screenshots written to ${outDir.pathname} (API ${apiBase})`);
