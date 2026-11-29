/**
 * 设计器真机 E2E（手动/里程碑用；不进 verify:all，避免 CI 浏览器依赖抖动）：
 * 起一个带原生工作流的 modu serve → Playwright 打开流程设计器 →
 * 保存 → 发起实例 → API 审批 → 刷新实例 → 断言运行态着色（已完成节点绿勾）→ 截图。
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0, failed = 0;
const check = (name, ok, detail) => { if (ok) { passed += 1; console.log(`  ✓ ${name}`); } else { failed += 1; console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 240)}`}`); } };

const tmp = mkdtempSync(path.join(os.tmpdir(), "wf-designer-e2e-"));
const project = path.join(tmp, "proj");
const modu = path.join(project, ".modu");
mkdirSync(modu, { recursive: true });
writeFileSync(path.join(modu, "project.json"), JSON.stringify({ version: 1, id: "wf-native", title: "设计器 E2E", defaultRoute: "/" }));
writeFileSync(path.join(modu, "commands.json"), "[]\n");
for (const file of ["rules.json", "integrations.json", "machines.json", "schedules.json", "menus.json"]) writeFileSync(path.join(modu, file), "[]\n");
mkdirSync(path.join(modu, "workflow-templates"), { recursive: true });
writeFileSync(path.join(modu, "workflow-templates", "e2e-template.json"), JSON.stringify({
  schemaVersion: "1.0", key: "e2e-template", name: "E2E 项目模板", version: "1.0.0",
  nodes: [
    { id: "start", type: "start", name: "发起" },
    { id: "appr", type: "approval", name: "模板审批", config: { assignees: [{ source: "user", value: "u-mgr" }], mode: "any" } },
    { id: "end", type: "end", name: "结束" },
  ],
  edges: [
    { id: "t1", source: "start", target: "appr" },
    { id: "t2", source: "appr", target: "end" },
  ],
}, null, 2));
writeFileSync(path.join(modu, "iam.json"), JSON.stringify({
  version: 1,
  users: [
    { id: "u-mgr", username: "mgr", status: "active", orgId: "o-a" },
    { id: "u-fin", username: "fin", status: "active", orgId: "o-a" },
  ],
  roles: [{ id: "r-fin", code: "finance", name: "财务" }],
  userRoles: [{ userId: "u-mgr", roleId: "r-mgr" }, { userId: "u-fin", roleId: "r-fin" }],
  rolesExtra: [],
  orgs: [{ id: "o-a", parentId: null, code: "a", name: "A", orgType: "site", path: "/a/", status: "active", sort: 1 }],
  rolePermissions: [
    { roleId: "r-fin", permissionCode: "modu.workflow.define", dataScope: "tenant" },
    { roleId: "r-fin", permissionCode: "modu.workflow.read", dataScope: "tenant" },
    { roleId: "r-fin", permissionCode: "modu.workflow.start", dataScope: "tenant" },
    { roleId: "r-fin", permissionCode: "modu.workflow.decide", dataScope: "tenant" },
    { roleId: "r-mgr", permissionCode: "modu.workflow.decide", dataScope: "tenant" },
    { roleId: "r-mgr", permissionCode: "modu.workflow.read", dataScope: "tenant" },
  ],
}));
writeFileSync(path.join(tmp, "apps.json"), JSON.stringify({ apps: [{ app: "wf-native", dir: project }] }, null, 2));

const port = 38600 + (process.pid % 120);
const child = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
  cwd: root,
  env: { ...process.env, MODU_APPS_FILE: path.join(tmp, "apps.json"), VITE_PORT_SERVER: String(port), MODU_AUTH_DISABLED: "1", MODU_WORKFLOW_NATIVE: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stdout.on("data", (chunk) => (log += String(chunk)));
child.stderr.on("data", (chunk) => (log += String(chunk)));

const call = async (method, route, body, actor = "u-fin") => {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: { "content-type": "application/json", "x-modu-actor": actor },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed };
};

let browser;
try {
  console.log("=== 设计器真机 E2E ===");
  let ready = false;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const probe = await call("GET", "/api/apps").catch(() => ({ status: 0 }));
    if (probe.status === 200) { ready = true; break; }
    await sleep(400);
  }
  check("modu serve 就绪", ready, log.slice(-400));
  if (!ready) throw new Error("serve 未就绪");

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 940 }, deviceScaleFactor: 2 });
  await page.addInitScript(() => localStorage.setItem("modu-actor", "u-fin"));
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${port}/api/app/wf-native/workflow/designers/process?app=wf-native`, { waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  check("设计器页面加载（默认费用审批图）", (await page.locator("[data-node]").count()) >= 5);
  // 头部撤销/重做按钮 + 纯校验（不保存）
  const nodeCountBefore = await page.locator("[data-node]").count();
  await page.locator(".edge-plus").first().click();
  await page.locator("#insertMenu button", { hasText: "审批节点" }).click();
  await page.waitForTimeout(300);
  const nodeCountAfterInsert = await page.locator("[data-node]").count();
  await page.locator("#undoBtn").click();
  await page.waitForTimeout(300);
  const nodeCountAfterUndo = await page.locator("[data-node]").count();
  await page.locator("#redoBtn").click();
  await page.waitForTimeout(300);
  const nodeCountAfterRedo = await page.locator("[data-node]").count();
  await page.locator("#undoBtn").click();
  await page.waitForTimeout(300);
  check("头部撤销/重做按钮：插入 → 撤销 → 重做", nodeCountAfterInsert > nodeCountBefore && nodeCountAfterUndo === nodeCountBefore && nodeCountAfterRedo === nodeCountAfterInsert, { nodeCountBefore, nodeCountAfterInsert, nodeCountAfterUndo, nodeCountAfterRedo });
  await page.locator("#validate").click();
  await page.waitForTimeout(500);
  const validateOnlyIssues = await page.locator("#issues").innerText();
  check("验证按钮：纯校验不保存（校验通过（未保存））", validateOnlyIssues.includes("校验通过（未保存）"), validateOnlyIssues);

  // 边检查器：点条件边 → 出现 MBEL 编辑（直接派发 click，避免 SVG 背景矩形拦截坐标）
  await page.evaluate(() => {
    const edge = document.querySelectorAll("path.edge")[2];
    edge?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.waitForTimeout(300);
  const edgePanel = await page.locator("#inspector textarea").count();
  check("边检查器：选中边出现条件编辑", edgePanel === 1);

  // 保存 → 校验通过
  await page.locator("#save").click();
  await page.waitForTimeout(1200);
  const issues = await page.locator("#issues").innerText();
  check("保存校验通过", issues.includes("校验通过"), issues);

  // 发起实例
  await page.locator("#run").click();
  await page.waitForTimeout(1200);
  const logText = await page.locator("#log").innerText();
  check("发起实例成功", logText.includes("已发起"), logText.slice(0, 200));

  // 从页面日志/实例接口拿实例 id，直接 API 走完两级审批
  const instances = await call("GET", "/api/app/wf-native/workflow/instances?businessKey=WF-DESIGNER-1");
  const instanceId = instances.body?.instances?.[0]?.id;
  check("实例可反查", typeof instanceId === "string");
  const firstDetail = await call("GET", `/api/app/wf-native/workflow/instances/${instanceId}`);
  const firstTask = (firstDetail.body?.tasks ?? [])[0];
  await call("POST", `/api/app/wf-native/workflow/instances/${instanceId}/approve`, { taskId: firstTask?.id, comment: "E2E 主管通过" }, "u-mgr");
  // 金额默认 100 → 条件为假 → 直达结束（不再产生财务待办）
  const afterFirst = await call("GET", `/api/app/wf-native/workflow/instances/${instanceId}`);
  check("审批后实例 completed（小额走 default 直达结束）", afterFirst.body?.instance?.status === "completed", afterFirst.body?.instance?.status);

  // 刷新 → 运行态着色（已完成节点绿勾）
  await page.locator("#refresh").click();
  await page.waitForTimeout(800);
  const doneBadges = await page.locator(".node-card.run-done").count();
  const activeBadges = await page.locator(".node-card.run-active").count();
  check("运行态着色：已完成审批节点出现绿框/勾（run-done）", doneBadges >= 1 && activeBadges === 0, { doneBadges, activeBadges });

  // ---- 运行态回放：时间轴逐步高亮 ----
  const replayVisible = await page.locator("#replayBar").isVisible();
  const replayMax = Number(await page.locator("#replayRange").getAttribute("max"));
  await page.locator("#replayRange").fill("0");
  await page.locator("#replayRange").dispatchEvent("input");
  await page.waitForTimeout(300);
  const replayStep0 = await page.locator(".node-card.run-replay").count();
  const replayLabel = await page.locator("#replayLabel").innerText();
  await page.locator("#replayNext").click();
  await page.waitForTimeout(200);
  const replayStep1 = await page.locator(".node-card.run-replay").count();
  const replayDetail = await page.locator("#replayDetail").innerText();
  check("运行态回放：时间轴可逐步高亮节点", replayVisible && replayMax >= 1 && replayStep0 === 1 && replayStep1 === 1 && replayLabel.includes("回放 1/"), { replayVisible, replayMax, replayStep0, replayStep1, replayLabel });
  check("运行态回放：步骤详情含节点/审批人/任务状态", replayDetail.includes("主管审批") && replayDetail.includes("u-mgr"), replayDetail);
  await page.locator("#replayRange").fill("0");
  await page.locator("#replayRange").dispatchEvent("input");
  await page.waitForTimeout(200);
  const replayDetail0 = await page.locator("#replayDetail").innerText();
  check("运行态回放：首步详情（发起节点）", replayDetail0.length > 0 && replayDetail0 !== replayDetail, replayDetail0);
  await page.screenshot({ path: path.join(root, "design/designer-screenshots/designer-replay.png") });

  // ---- 实例列表：按 definitionKey 反查并切换 ----
  await page.locator("#listInstances").click();
  await page.waitForTimeout(700);
  const listRows = await page.locator("#instanceList button").count();
  check("实例列表：按 definitionKey 返回并渲染", listRows >= 1, listRows);
  await page.locator("#instanceList button").first().click();
  await page.waitForTimeout(700);
  const instanceLabel = await page.locator("#runHint").innerText();
  const replayAfterSwitch = await page.locator("#replayBar").isVisible();
  check("实例列表：点击切换实例并加载运行态/回放", instanceLabel.includes("当前实例") && replayAfterSwitch, { instanceLabel, replayAfterSwitch });

  // ---- 批量终止：起一个新实例 → 勾选 running 行 → 终止 ----
  await page.locator("#bizKey").fill("WF-E2E-BULK");
  await page.locator("#run").click();
  await page.waitForTimeout(900);
  // 我的待办：新实例在途（u-mgr 待办）
  await page.locator("#tasksAssignee").fill("u-mgr");
  await page.locator("#myTasks").click();
  await page.waitForTimeout(700);
  const myTasksText = await page.locator("#instanceList").innerText();
  check("我的待办：按待办人聚合待办列表", myTasksText.includes("主管审批") && myTasksText.includes("WF-E2E-BULK"), myTasksText.slice(0, 160));
  await page.locator("#tasksAssignee").fill("");
  await page.locator("#tasksScope").selectOption("current");
  await page.locator("#myTasks").click();
  await page.waitForTimeout(700);
  const scopedTasks = await page.locator("#instanceList").innerText();
  check("我的待办：按当前定义过滤", scopedTasks.includes("WF-E2E-BULK") || scopedTasks.includes("当前没有待办"), scopedTasks.slice(0, 160));
  await page.locator("#tasksScope").selectOption("");
  await page.locator("#tasksAssignee").fill("u-mgr");
  await page.locator("#tasksStatus").selectOption("approved");
  await page.locator("#myTasks").click();
  await page.waitForTimeout(700);
  const approvedTasks = await page.locator("#instanceList").innerText();
  check("我的待办：状态过滤（已通过历史任务）", approvedTasks.includes("主管审批"), approvedTasks.slice(0, 160));
  await page.locator("#tasksStatus").selectOption("");
  await page.locator("#tasksAssignee").fill("");
  await page.locator("#listInstances").click();
  await page.waitForTimeout(700);
  const runningRow = page.locator("#instanceList div").filter({ hasText: "running" }).first();
  await runningRow.locator("input[type=checkbox]").check();
  await page.locator("#bulkTerminate").click();
  await page.waitForTimeout(900);
  const bulkLog = await page.locator("#log").innerText();
  check("批量终止：勾选 running 实例并终止成功", bulkLog.includes("批量终止") && bulkLog.includes("1/1 成功"), bulkLog.slice(0, 240));
  await page.locator("#listInstances").click();
  await page.waitForTimeout(600);
  const bulkRow = page.locator("#instanceList div").filter({ hasText: "WF-E2E-BULK" }).first();
  const bulkRowText = await bulkRow.innerText();
  check("批量终止：列表刷新后该实例为 cancelled", bulkRowText.includes("cancelled"), bulkRowText);
  await page.screenshot({ path: path.join(root, "design/designer-screenshots/designer-runstate.png") });

  // ---- 实例评论：加评论 → 事件可见 ----
  await page.locator("#bizKey").fill("WF-E2E-COMMENT");
  await page.locator("#run").click();
  await page.waitForTimeout(900);
  const commentAnswers = ["E2E 评论：金额由主管确认"];
  const onCommentDialog = async (dialog) => { await dialog.accept(commentAnswers.shift() ?? ""); };
  page.on("dialog", onCommentDialog);
  await page.locator("#addComment").click();
  await page.waitForTimeout(800);
  page.off("dialog", onCommentDialog);
  const commentLog = await page.locator("#log").innerText();
  const commentDetail = await call("GET", "/api/app/wf-native/workflow/instances/" + (await call("GET", "/api/app/wf-native/workflow/instances?businessKey=WF-E2E-COMMENT")).body.instances[0].id);
  const commentEvents = (commentDetail.body?.events ?? []).filter((event) => event.type === "instance.comment" || String(event.type).includes("comment"));
  const addSignAnswers = ["u-op"];
  const onAddSignDialog = async (dialog) => { await dialog.accept(addSignAnswers.shift() ?? ""); };
  page.on("dialog", onAddSignDialog);
  await page.locator("#addSignatory").click();
  await page.waitForTimeout(800);
  page.off("dialog", onAddSignDialog);
  const addSignLog = await page.locator("#log").innerText();
  const signInstanceId = (await call("GET", "/api/app/wf-native/workflow/instances?businessKey=WF-E2E-COMMENT")).body.instances[0].id;
  const signedDetail = await call("GET", `/api/app/wf-native/workflow/instances/${signInstanceId}`);
  const signedTask = (signedDetail.body?.tasksAll ?? []).find((task) => task.assignee === "u-op" && task.status === "pending");
  check("加签：新任务出现在实例待办", addSignLog.includes("已加签") && signedTask !== undefined, { log: addSignLog.slice(0, 160), signedTask });
  if (signedTask) {
    const removeAnswers = [String(signedTask.id)];
    const onRemoveSignDialog = async (dialog) => { await dialog.accept(removeAnswers.shift() ?? ""); };
    page.on("dialog", onRemoveSignDialog);
    await page.locator("#removeSignatory").click();
    await page.waitForTimeout(800);
    page.off("dialog", onRemoveSignDialog);
    const afterRemove = await call("GET", `/api/app/wf-native/workflow/instances/${signInstanceId}`);
    const removedTask = (afterRemove.body?.tasksAll ?? []).find((task) => task.id === signedTask.id);
    check("减签：加签任务被取消", removedTask?.status === "cancelled", removedTask);
  }
  await page.locator("#showEvents").click();
  await page.waitForTimeout(400);
  const eventsText = await page.locator("#instanceList").innerText();
  check("事件时间线：展示实例事件（含评论）", eventsText.includes("instance.comment") && eventsText.includes("instance.started"), eventsText.slice(0, 200));
  await page.locator("#eventsFilter").selectOption("task");
  await page.waitForTimeout(300);
  const taskEventsText = await page.locator("#instanceList").innerText();
  await page.locator("#eventsFilter").selectOption("instance");
  await page.waitForTimeout(300);
  const instanceEventsText = await page.locator("#instanceList").innerText();
  check("事件时间线：按类型过滤（任务/实例）", taskEventsText.includes("instance.tasks.created") && !taskEventsText.includes("instance.comment") && instanceEventsText.includes("instance.started") && instanceEventsText.includes("instance.comment"), { taskEventsText: taskEventsText.slice(0, 140), instanceEventsText: instanceEventsText.slice(0, 140) });
  await page.locator("#eventsFilter").selectOption("");
  check("实例评论：添加后事件可见", commentLog.includes("评论已添加") && commentEvents.some((event) => JSON.stringify(event).includes("金额由主管确认")), commentEvents);

  // ---- 撤回实例：发起 → 撤回 → 状态 cancelled ----
  await page.locator("#bizKey").fill("WF-E2E-WITHDRAW");
  await page.locator("#run").click();
  await page.waitForTimeout(900);
  const withdrawAnswers = [""];
  const onWithdrawDialog = async (dialog) => { await dialog.accept(withdrawAnswers.shift() ?? ""); };
  page.on("dialog", onWithdrawDialog);
  await page.locator("#withdrawInstance").click();
  await page.waitForTimeout(900);
  page.off("dialog", onWithdrawDialog);
  const withdrawLog = await page.locator("#log").innerText();
  const withdrawInstances = await call("GET", "/api/app/wf-native/workflow/instances?businessKey=WF-E2E-WITHDRAW");
  const withdrawButton = page.locator("#withdrawInstance");
  check("撤回实例：撤回后按钮按 withdrawable 禁用（服务端判定）", await withdrawButton.isDisabled(), await withdrawButton.getAttribute("title"));
  check("撤回实例：发起人撤回后状态 cancelled", withdrawLog.includes("实例已撤回") && (withdrawInstances.body?.instances ?? []).some((item) => item.business_key === "WF-E2E-WITHDRAW" && item.status === "cancelled"), { withdrawLog: withdrawLog.slice(0, 160), instances: withdrawInstances.body?.instances });

  // ---- 决策表编辑：新增表 + 构建器生成规则条件 + 输出 → 保存到定义 ----
  await page.locator("#tables").click();
  await page.waitForTimeout(200);
  await page.locator("#tableAdd").click();
  await page.locator("#tableEditor input[placeholder='表 id']").fill("amount-tier");
  await page.locator("#tableEditor button", { hasText: "+ 规则" }).click();
  await page.waitForTimeout(200);
  const ruleCard = page.locator("#tableEditor > div").filter({ hasText: "规则 rule-1" });
  await ruleCard.locator("select").first().selectOption("__custom");
  await ruleCard.locator("input[placeholder='字段名（如 amount）']").fill("amount");
  await ruleCard.locator("select").nth(1).selectOption(">=");
  await ruleCard.locator("input[placeholder='比较值']").fill("1000");
  await ruleCard.locator("select").nth(2).selectOption("number");
  await ruleCard.locator("button", { hasText: "生成条件" }).click();
  await ruleCard.locator("textarea").fill("tier=vip\nlimit==form.amount * 2");
  await page.waitForTimeout(200);
  await page.locator("#tableSave").click();
  await page.waitForTimeout(300);
  // 表格编辑只改本地定义；再点画布「保存」才落到服务端
  await page.locator("#save").click();
  await page.waitForTimeout(800);
  const defWithTables = await call("GET", "/api/app/wf-native/workflow/definitions/expense-approval");
  const table = defWithTables.body?.definition?.decisionTables?.[0];
  check("决策表编辑：规则条件经构建器生成并保存到定义",
    table?.id === "amount-tier" && table?.rules?.[0]?.when?.[0]?.source === "form.amount >= 1000" && table?.rules?.[0]?.outputs?.tier === "vip" && table?.rules?.[0]?.outputs?.limit?.source === "form.amount * 2",
    table);

  // ---- 表单设计器：从定义载入 → 保存 formSpec ----
  const formPage = await browser.newPage({ viewport: { width: 1500, height: 940 }, deviceScaleFactor: 2 });
  await formPage.addInitScript(() => localStorage.setItem("modu-actor", "u-fin"));
  await formPage.goto(`http://127.0.0.1:${port}/api/app/wf-native/workflow/designers/form?app=wf-native`, { waitUntil: "networkidle" });
  await formPage.waitForTimeout(400);
  await formPage.locator("#defKey").fill("expense-approval");
  await formPage.locator("#load").click();
  await formPage.waitForTimeout(600);
  const loadIssues = await formPage.locator("#issues").innerText();
  check("表单设计器：从定义载入成功", loadIssues.includes("已载入定义"), loadIssues);
  await formPage.locator("#save").click();
  await formPage.waitForTimeout(800);
  const saveIssues = await formPage.locator("#issues").innerText();
  check("表单设计器：保存 formSpec 到定义", saveIssues.includes("已保存 formSpec"), saveIssues);
  const defWithForm = await call("GET", "/api/app/wf-native/workflow/definitions/expense-approval");
  check("formSpec 已随定义持久化（4 个字段）", (defWithForm.body?.definition?.formSpec?.fields ?? []).length === 4, defWithForm.body?.definition?.formSpec);
  // 分区：加一个分区并保存
  await formPage.locator("#addSection").click();
  await formPage.waitForTimeout(200);
  await formPage.locator("#sectionRows input").first().fill("基本信息");
  await formPage.locator("#sectionRows input").nth(1).fill("reason,amount");
  await formPage.waitForTimeout(200);
  await formPage.locator("#save").click();
  await formPage.waitForTimeout(700);
  const defWithSections = await call("GET", "/api/app/wf-native/workflow/definitions/expense-approval");
  const section = defWithSections.body?.definition?.formSpec?.sections?.[0];
  check("formSpec 分区：保存后随定义持久化", section?.title === "基本信息" && JSON.stringify(section?.fields) === '["reason","amount"]', section);
  await formPage.screenshot({ path: path.join(root, "design/designer-screenshots/form-designer-v2.png") });
  await formPage.close();

  // ---- 从模板新建流程（合同会签：并行 + 汇合） ----
  await page.locator("#newFromTemplate").click();
  await page.waitForTimeout(200);
  const templateCards = await page.locator("#templateList button").count();
  const templateText = await page.locator("#templateList").innerText();
  check("模板弹窗：内置模板 + 项目模板分组", templateCards >= 4 && templateText.includes("项目模板（.modu/workflow-templates）") && templateText.includes("E2E 项目模板"), { templateCards, templateText: templateText.slice(0, 200) });
  const templateAnswers = ["contract-e2e"];
  const onTemplateDialog = async (dialog) => { await dialog.accept(templateAnswers.shift() ?? ""); };
  page.on("dialog", onTemplateDialog);
  await page.locator("#templateList button").filter({ hasText: "合同会签" }).click();
  await page.waitForTimeout(1000);
  page.off("dialog", onTemplateDialog);
  const templateDef = await call("GET", "/api/app/wf-native/workflow/definitions/contract-e2e");
  const templateNodes = (templateDef.body?.definition?.nodes ?? []).map((node) => node.type);
  check("从模板新建：合同会签模板含并行/汇合节点并落库", templateCards >= 3 && templateNodes.includes("parallel") && templateNodes.includes("join") && templateDef.status === 200, { templateCards, templateNodes });
  // 存为项目模板：当前定义（contract-e2e）写入项目模板目录并被 /templates 读回
  await page.locator("#saveTemplate").click();
  await page.waitForTimeout(700);
  const projectTemplates = await call("GET", "/api/app/wf-native/workflow/templates");
  const savedTemplate = (projectTemplates.body?.templates ?? []).find((item) => item.key === "contract-e2e");
  check("存为模板：当前定义写入 .modu/workflow-templates 并读回", savedTemplate?.definition?.nodes?.some((node) => node.type === "parallel"), savedTemplate?.file);
  // 删除该模板：重新打开模板弹窗 → 卡片上的"删除"→ 确认 → 模板目录不再包含
  const deleteAnswers = ["yes"];
  const onDeleteDialog = async (dialog) => { await dialog.accept(deleteAnswers.length > 0 ? "确认" : ""); };
  page.on("dialog", onDeleteDialog);
  await page.locator("#newFromTemplate").click();
  await page.waitForTimeout(700);
  const projectCard = page.locator("#templateList button").filter({ hasText: "E2E 项目模板" }).first();
  await projectCard.locator("span", { hasText: "删除" }).click();
  await page.waitForTimeout(700);
  page.off("dialog", onDeleteDialog);
  const templatesAfterDelete = await call("GET", "/api/app/wf-native/workflow/templates");
  check("删除项目模板：卡片删除后目录不再包含", !(templatesAfterDelete.body?.templates ?? []).some((item) => item.key === "e2e-template"), (templatesAfterDelete.body?.templates ?? []).map((item) => item.key));
  await page.locator("#templateClose").click();

  // ---- 表单设计器跳转（携带 def 上下文并自动载入） ----
  const [formPopup] = await Promise.all([
    page.waitForEvent("popup"),
    page.locator("#openFormDesigner").click(),
  ]);
  await formPopup.waitForLoadState("networkidle");
  const popupUrl = formPopup.url();
  await formPopup.evaluate(() => localStorage.setItem("modu-actor", "u-fin"));
  await formPopup.reload({ waitUntil: "networkidle" });
  await formPopup.waitForTimeout(900);
  const popupIssues = await formPopup.locator("#issues").innerText();
  check("表单设计器跳转：URL 携带 def 并自动载入", popupUrl.includes("def=contract-e2e") && popupUrl.includes("/designers/form") && popupIssues.includes("已载入定义"), { popupUrl, popupIssues: popupIssues.slice(0, 120) });
  // 反向跳回流程设计器
  const [processPopup] = await Promise.all([
    formPopup.waitForEvent("popup"),
    formPopup.locator("#openProcessDesigner").click(),
  ]);
  await processPopup.waitForLoadState("networkidle");
  const processUrl = processPopup.url();
  check("表单设计器反向跳转：URL 携带 def 回到流程设计器", processUrl.includes("/designers/process") && processUrl.includes("def=contract-e2e"), processUrl);
  await processPopup.close();
  // ---- 导入引擎定义（JSON 文件 → import-engine → 载入画布） ----
  const engineFile = path.join(tmp, "engine-definition.json");
  writeFileSync(engineFile, JSON.stringify({
    definition: {
      schemaVersion: "1.0", key: "engine-imported", name: "引擎导入流程", version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "开始" },
        { id: "appr", type: "approval", name: "主管审批", config: { assignee: { source: "role", value: "manager" }, mode: "any" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "e1", source: "start", target: "appr" },
        { id: "e2", source: "appr", target: "end" },
      ],
    },
  }, null, 2));
  await page.locator("#engineFileInput").setInputFiles(engineFile);
  await page.waitForTimeout(1200);
  const engineLog = await page.locator("#log").innerText();
  const engineNodeCount = await page.locator("[data-node]").count();
  const engineMeta = await page.locator("#defMeta").innerText();
  check("导入引擎定义：映射并载入画布（未保存提示）", engineLog.includes("已导入引擎定义 engine-imported@1.0.0") && engineNodeCount === 3 && engineMeta.includes("未保存"), { engineLog: engineLog.slice(0, 200), engineNodeCount, engineMeta });
  // 流程设置：发起角色 + 禁止撤回 + 业务日历 → 保存落库
  await page.locator("#openSettings").click();
  await page.waitForTimeout(200);
  await page.locator("#settingsInitiatorRoles").fill("fin, manager");
  await page.locator("#settingsAllowWithdraw").uncheck();
  await page.locator("#settingsBusinessCalendar").check();
  await page.locator("#settingsApply").click();
  await page.waitForTimeout(400);
  await page.locator("#save").click();
  await page.waitForTimeout(1000);
  const settingsDef = await call("GET", "/api/app/wf-native/workflow/definitions/engine-imported");
  const savedSettings = settingsDef.body?.definition?.settings;
  check("流程设置：发起角色/禁止撤回/业务日历保存并落库",
    JSON.stringify(savedSettings?.initiatorRoles) === '["fin","manager"]' && savedSettings?.allowWithdraw === false && savedSettings?.businessCalendar === true,
    savedSettings);

  await formPopup.close();

  // ---- 导出 JSON / 另存为新定义 ----
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.locator("#exportJson").click(),
  ]);
  const downloadName = download.suggestedFilename();
  check("导出 JSON：下载文件名为 <key>@<version>.json", /^[^@/]+@[^@/]+\.json$/.test(downloadName), downloadName);

  const copyAnswers = ["expense-approval-copy", "1.0.0"];
  const onCopyDialog = async (dialog) => { await dialog.accept(copyAnswers.shift() ?? ""); };
  page.on("dialog", onCopyDialog);
  await page.locator("#saveAsNew").click();
  await page.waitForTimeout(900);
  page.off("dialog", onCopyDialog);
  const copyDefs = await call("GET", "/api/app/wf-native/workflow/definitions?key=expense-approval-copy");
  check("另存为新定义：副本落库（新 key）", copyDefs.status === 200 && (copyDefs.body?.definitions ?? []).some((item) => item.key === "expense-approval-copy"), copyDefs.body?.definitions);

  // ---- 嵌入宿主桥：iframe 内保存 → 父页面收到 oct-modu-embed:event(saved) ----
  const embedPage = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  await embedPage.addInitScript(() => localStorage.setItem("modu-actor", "u-fin"));
  await embedPage.setContent(`<!doctype html><body style="margin:0"><script>
    window.__embedEvents = [];
    window.addEventListener("message", (event) => { if (event.data && event.data.type === "oct-modu-embed:event") window.__embedEvents.push(event.data); });
  <\/script><iframe id="f" src="http://127.0.0.1:${port}/api/app/wf-native/workflow/designers/process?app=wf-native&def=expense-approval" style="width:100%;height:700px;border:0"></iframe></body>`);
  await embedPage.waitForTimeout(1500);
  const frame = embedPage.frameLocator("#f");
  await frame.locator("#save").click();
  await embedPage.waitForTimeout(800);
  const embedEvents = await embedPage.evaluate(() => window.__embedEvents ?? []);
  check("嵌入桥：设计器保存 → 父页面收到 saved 语义事件", embedEvents.some((event) => event.name === "saved" && event.payload?.action === "save"), embedEvents);
  await embedPage.close();

  // ---- 打开定义：从定义清单选择并载入 ----
  const pickPage = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  await pickPage.addInitScript(() => localStorage.setItem("modu-actor", "u-fin"));
  await pickPage.goto(`http://127.0.0.1:${port}/api/app/wf-native/workflow/designers/process?app=wf-native`, { waitUntil: "networkidle" });
  await pickPage.waitForTimeout(800);
  const optionCount = await pickPage.locator("#openDefinition option").count();
  const target = pickPage.locator("#openDefinition option").filter({ hasText: "expense-approval@1.0.0" }).first();
  const targetValue = await target.getAttribute("value");
  await pickPage.locator("#openDefinition").selectOption(targetValue ?? "");
  await pickPage.waitForTimeout(800);
  const pickedMeta = await pickPage.locator("#defMeta").innerText();
  check("打开定义：清单可选并载入（定义清单 API）", optionCount >= 2 && pickedMeta.includes("expense-approval"), { optionCount, pickedMeta });
  await pickPage.locator("#definitionSearch").fill("expense");
  await pickPage.waitForTimeout(600);
  const searchOptions = await pickPage.locator("#openDefinition option").allInnerTexts();
  const searchFiltered = searchOptions.slice(1).every((text) => text.toLowerCase().includes("expense"));
  await pickPage.locator("#definitionStatus").selectOption("published");
  await pickPage.waitForTimeout(600);
  const statusOptions = await pickPage.locator("#openDefinition option").allInnerTexts();
  const statusFiltered = statusOptions.slice(1).every((text) => text.includes("published"));
  check("定义清单：搜索 + 状态筛选生效", searchFiltered && searchOptions.length >= 2 && statusFiltered && statusOptions.length >= 2, { searchOptions, statusOptions });
  await pickPage.close();

  // ---- 版本切换：历史版本只读 ----
  const currentDef = await call("GET", "/api/app/wf-native/workflow/definitions/expense-approval");
  await call("POST", "/api/app/wf-native/workflow/definitions", { definition: { ...currentDef.body.definition, version: "1.0.1" } });
  const versionPage = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  await versionPage.addInitScript(() => localStorage.setItem("modu-actor", "u-fin"));
  await versionPage.goto(`http://127.0.0.1:${port}/api/app/wf-native/workflow/designers/process?app=wf-native`, { waitUntil: "networkidle" });
  await versionPage.waitForTimeout(900);
  const latestOption = versionPage.locator("#openDefinition option").filter({ hasText: "expense-approval@1.0.1" }).first();
  await versionPage.locator("#openDefinition").selectOption(await latestOption.getAttribute("value"));
  await versionPage.waitForTimeout(900);
  const versionOptionCount = await versionPage.locator("#definitionVersion option").count();
  await versionPage.locator("#definitionVersion").selectOption("1.0.0");
  await versionPage.waitForTimeout(900);
  const historicalMeta = await versionPage.locator("#defMeta").innerText();
  const saveDisabled = await versionPage.locator("#save").isDisabled();
  const forkVisible = await versionPage.locator("#forkVersion").isVisible();
  check("版本切换：历史版本只读且提供另存新版本", versionOptionCount >= 2 && historicalMeta.includes("历史版本只读") && saveDisabled && forkVisible, { versionOptionCount, historicalMeta, saveDisabled, forkVisible });
  // 另存新版本：1.0.0 → 1.0.2，保存后成为新版本
  versionPage.once("dialog", (dialog) => dialog.accept("1.0.2"));
  await versionPage.locator("#forkVersion").click();
  await versionPage.waitForTimeout(300);
  const forkMeta = await versionPage.locator("#defMeta").innerText();
  await versionPage.locator("#save").click();
  await versionPage.waitForTimeout(900);
  const defsAfterFork = await call("GET", "/api/app/wf-native/workflow/definitions?key=expense-approval");
  const forkedVersion = (defsAfterFork.body?.definitions ?? []).find((item) => item.version === "1.0.2");
  check("另存新版本：历史版本复制为 1.0.2 并落库", forkMeta.includes("1.0.2") && forkedVersion?.status === "published", { forkMeta, forkedVersion });
  await versionPage.close();

  // ---- 校验问题点击定位节点 ----
  const focusPage = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  await focusPage.addInitScript(() => {
    localStorage.setItem("modu-actor", "u-fin");
    localStorage.setItem("wf-designer-def", JSON.stringify({
      schemaVersion: "1.0", key: "bad-focus", name: "坏定义", version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "appr", type: "approval", name: "缺审批人节点", config: { mode: "any" } },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "bf1", source: "start", target: "appr" },
        { id: "bf2", source: "appr", target: "end" },
      ],
    }));
  });
  await focusPage.goto(`http://127.0.0.1:${port}/api/app/wf-native/workflow/designers/process?app=wf-native`, { waitUntil: "networkidle" });
  await focusPage.waitForTimeout(600);
  await focusPage.locator("#validate").click();
  await focusPage.waitForTimeout(600);
  const issueText = await focusPage.locator("#issues").innerText();
  const issueLine = focusPage.locator("#issues div").filter({ hasText: "MISSING_ASSIGNEES" }).first();
  await issueLine.click();
  await focusPage.waitForTimeout(400);
  const selectedName = await focusPage.locator("#inspector input").first().inputValue().catch(() => "");
  const selectedCard = await focusPage.locator('[data-node="appr"] .node-card.sel').count();
  check("校验问题点击定位节点（MISSING_ASSIGNEES → appr 选中）", issueText.includes("点击定位节点 appr") && selectedName === "缺审批人节点" && selectedCard === 1, { issueText: issueText.slice(0, 160), selectedName, selectedCard });
  // 保存失败路径同样返回结构化 problems 并可定位
  await focusPage.locator("#save").click();
  await focusPage.waitForTimeout(600);
  const saveIssueText = await focusPage.locator("#issues").innerText();
  const saveIssueLine = focusPage.locator("#issues div").filter({ hasText: "MISSING_ASSIGNEES" }).first();
  await saveIssueLine.click();
  await focusPage.waitForTimeout(300);
  const selectedAfterSave = await focusPage.locator("#inspector input").first().inputValue().catch(() => "");
  check("保存失败也返回结构化 problems 并可点击定位", saveIssueText.includes("点击定位节点 appr") && selectedAfterSave === "缺审批人节点", { saveIssueText: saveIssueText.slice(0, 160), selectedAfterSave });
  // 实时校验：删掉 start 节点 → 650ms 后自动出现 MISSING_START → 撤销后自动恢复
  await focusPage.evaluate(() => document.querySelectorAll('[data-node="start"]').forEach((node) => node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))));
  await focusPage.keyboard.press("Delete");
  await focusPage.waitForTimeout(1400);
  const liveIssues = await focusPage.locator("#issues").innerText();
  await focusPage.keyboard.press("Control+z");
  await focusPage.waitForTimeout(1400);
  const restoredIssues = await focusPage.locator("#issues").innerText();
  const liveDetected = ["UNREACHABLE_NODE", "MISSING_START", "DEAD_END"].some((code) => liveIssues.includes(code));
  check("实时校验：编辑后自动校验并可用撤销恢复", liveDetected && restoredIssues.includes("MISSING_ASSIGNEES"), { liveIssues: liveIssues.slice(0, 120), restoredIssues: restoredIssues.slice(0, 120) });
  // 检查器内联提示：选中 appr 后显示该节点问题
  await focusPage.evaluate(() => {
    const group = document.querySelector('[data-node="appr"]');
    const rect = group.getBoundingClientRect();
    group.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: rect.x + 20, clientY: rect.y + 20 }));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  await focusPage.waitForTimeout(900);
  const inspectorWarning = await focusPage.locator("#inspector").innerText();
  check("检查器内联问题：当前节点 MISSING_ASSIGNEES 提示", inspectorWarning.includes("MISSING_ASSIGNEES") && inspectorWarning.includes("审批节点 appr"), inspectorWarning.slice(0, 160));
  const problemBadge = await focusPage.locator('[data-node="appr"] .problem-badge').count();
  check("画布问题标记：问题节点红色角标", problemBadge === 1, problemBadge);
  // 边级问题：悬空边 → 点击问题行定位连线（独立页面，避免 addInitScript 覆盖 localStorage）
  const edgePage = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  await edgePage.addInitScript(() => {
    localStorage.setItem("modu-actor", "u-fin");
    localStorage.setItem("wf-designer-def", JSON.stringify({
      schemaVersion: "1.0", key: "bad-edge-flow", name: "坏边定义", version: "1.0.0",
      nodes: [
        { id: "start", type: "start", name: "发起" },
        { id: "end", type: "end", name: "结束" },
      ],
      edges: [
        { id: "dup-edge", source: "start", target: "end" },
        { id: "dup-edge", source: "start", target: "end" },
      ],
    }));
  });
  await edgePage.goto(`http://127.0.0.1:${port}/api/app/wf-native/workflow/designers/process?app=wf-native`, { waitUntil: "networkidle" });
  await edgePage.waitForTimeout(700);
  await edgePage.locator("#validate").click();
  await edgePage.waitForTimeout(800);
  const edgeIssueText = await edgePage.locator("#issues").innerText();
  await edgePage.locator("#issues div").filter({ hasText: "DUPLICATE_EDGE" }).first().click();
  await edgePage.waitForTimeout(500);
  const edgeInspectorText = await edgePage.locator("#inspector").innerText();
  check("边级问题点击定位连线并内联提示", edgeIssueText.includes("点击定位连线 dup-edge") && edgeInspectorText.includes("start → end") && edgeInspectorText.includes("DUPLICATE_EDGE"), { edgeIssueText: edgeIssueText.slice(0, 140), edgeInspectorText: edgeInspectorText.slice(0, 160) });
  const problemEdgeCount = await edgePage.locator("path.edge.has-problem").count();
  check("画布问题标记：问题连线红色虚线", problemEdgeCount >= 1, problemEdgeCount);
  await edgePage.locator("#problemFilter").selectOption("edge");
  await edgePage.waitForTimeout(300);
  const edgeFilterText = await edgePage.locator("#issues").innerText();
  await edgePage.locator("#problemFilter").selectOption("node");
  await edgePage.waitForTimeout(300);
  const nodeFilterText = await edgePage.locator("#issues").innerText();
  check("问题面板筛选：连线/节点", edgeFilterText.includes("DUPLICATE_EDGE") && nodeFilterText.includes("当前筛选下没有匹配的问题"), { edgeFilterText: edgeFilterText.slice(0, 120), nodeFilterText: nodeFilterText.slice(0, 120) });
  await edgePage.close();
  await focusPage.close();

  // ---- ?def= 深链：直接载入指定定义 ----
  const deepPage = await browser.newPage({ viewport: { width: 1200, height: 760 } });
  await deepPage.addInitScript(() => localStorage.setItem("modu-actor", "u-fin"));
  await deepPage.goto(`http://127.0.0.1:${port}/api/app/wf-native/workflow/designers/process?app=wf-native&def=expense-approval`, { waitUntil: "networkidle" });
  await deepPage.waitForTimeout(600);
  const meta = await deepPage.locator("#defMeta").innerText();
  check("?def= 深链载入指定定义", meta.includes("expense-approval"), meta);
  await deepPage.close();
  check("浏览器无 JS 报错", errors.length === 0, errors);
} catch (error) {
  failed += 1;
  console.log(`  ✗ 未捕获异常：${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (browser) await browser.close();
  child.kill("SIGTERM");
  await sleep(800);
  if (child.exitCode === null) child.kill("SIGKILL");
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${failed === 0 ? "✓" : "✗"} 设计器 E2E：${passed} 通过 / ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
