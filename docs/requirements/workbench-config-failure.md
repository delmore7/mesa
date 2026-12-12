# 提案：API-only serve + hub 工作台「登录后空壳」（跨源配置端点 403 + 失败静默）

> 状态：**已复现并修复（2026-12-12）** · 来源：应用侧 gap（intake #3 → 公开镜像 [delmore7/mesa#3](https://github.com/delmore7/mesa/issues/3)）
> 影响面：`modu-server/src/main.ts`（配置端点来源门）· `packages/core/src/config/{hubSource,bootstrap}.ts`（失败可见）
> · `packages/core/src/app/App.tsx`（首屏 banner）
> 门禁：`verify:apps` 52 → **54**（白名单源 200 / 非白名单 403）· `verify:hub` 46 · `verify:binding` 56 · `verify:surfaces` 26 · `verify:docs`
> 未做：多应用下的 appId 贯穿与登录路径（§5，另立一条）。

## 0. 一句话

页面 DSL 没坏，**是配置没到**：workbench 启动期只拉一次 `/__modu/config`，跨源部署时这个端点
只认回环来源 → **403**；而失败被 `fetchHubConfig` 吞成 `undefined`、只落一行 `console.warn`
→ 登录能成功、进去菜单/页面全无、**没有任何报错**。

## 1. 复现（浏览器实测，API-only serve + hub）

环境：单应用、`auth: "org"`、`modu new` 项目 + 一份两页的 `menus.json`；`serve` 不带 `--dist`（纯 API），
`hub` 绑 `0.0.0.0` 供局域网访问，serve 配 `MODU_CORS_ORIGINS=<hub 源>`。

```
打开  http://192.168.1.61:3491/?project=gapapi&server=http%3A%2F%2F127.0.0.1%3A5391
  GET /__modu/config                      → 403   ← Origin: http://192.168.1.61:3491
  console: "[modu] hub 配置拉取失败，回退本地库（业务台仍可用）"
  用户在登录页输入 admin/**** → POST /api/auth/login 200（跨源白名单放行）
  整页重载 → GET /__modu/config 再 403
  结果：侧栏只剩内置项，「复现菜单 / 复现页面」不出现；首屏无任何错误提示
```

对照：同一个页面改走 hub 同源反代（`http://192.168.1.61:3491/`，hub 302 代填 `server=/__srv__`）
→ 配置 200、菜单与页面正常。**差别只在「配置请求带不带 Orgion、带的是什么」。**

## 2. 根因（两处，都改掉了）

### 2.1 配置端点的来源门与其它跨源面不是同一把尺

`main.ts` 的 `/__modu/config` 与 `/api/app/:appId/__modu/config` 只用 `loopbackOriginAllowed`
（只认 127.0.0.1 / localhost），而同进程其余 `/api/*` 按 `MODU_CORS_ORIGINS` 放行。
于是跨源部署里「运维照文档配了白名单、数据/命令/登录全通，唯独配置端点 403」——
workbench 于是拿不到 pages/menus。`scripts/verify-datastat-browser.mjs:318` 早就为此绕开过：
注释写着「URL 只带 `?project=`，不带 `&server=`：带了它，配置源也会跟着指向 serve」——
那条绕行就是本缺陷的化石。

**改法**：抽一个 `configOriginAllowed(origin)` = 回环 **或** 命中 `MODU_CORS_ORIGINS`；两个配置端点都用它。
非白名单源仍然 403（把门放宽到「运维显式声明的源」，不是拆门；载荷本来就不含凭据）。

### 2.2 失败被吞掉 = 「无报错」

`fetchHubConfig` 过去把非 2xx / 4s 超时 / 抛错一律 `return undefined`，`bootstrapConfig`
只 `console.warn` 一行就继续。用户看到的是「登录成功但什么都没有」。

**改法**：`fetchHubConfig` 记下 `{ endpoint, status?, reason }`（`hubConfigFailure()`）；
bootstrap 把它写进既有的 `window.__moduBootError`（`main.tsx` 启动诊断同一出口）；
`App.tsx` 顶部渲染一条 `Alert banner`：端点 + 原因 + 「重新加载」按钮（整页 reload，
不做运行期重灌 —— 配置水合牵动全部 store，代价不值）。

## 3. 修后实测

| 场景 | 修前 | 修后 |
|---|---|---|
| 跨源 `?server=<abs>`，源在白名单 | 配置 403，空壳无报错 | 配置 200，项目菜单/页面出现 |
| 跨源 `?server=<abs>`，源**不**在白名单 | 配置 403，空壳无报错 | 首屏红色 banner：`配置加载失败：<endpoint>（Failed to fetch）` + 重新加载 |
| 非白名单源直连 serve 配置端点 | 403 | **仍然 403**（门没拆） |
| 无 Origin（curl / 同源反代） | 200 | 200（不变） |

门禁：`verify:apps` 54/54（新增两条断言）· `verify:hub` 46/46 · `verify:binding` 56/56 ·
`verify:surfaces` 26/26 · `verify:docs` 全绿 · `tsc`（server / workbench）通过。

## 4. 为什么不是「多应用 400」那一条

多应用（`MODU_APPS` 两个 app）下 hub 工作台确实也会空壳：hub 的 302 只代填 `server=/__srv__`，
不代填 `app=`，前端两个解析器也只认 `?app=` 而不读注入的 `window.__MODU_APP_ID__`，
于是 `/__srv__/__modu/config` 撞上 serve 的「多应用必须显式指定应用」→ 400。
那条**本次没有改**，因为同一形态下登录本身就不通：

```
POST /api/auth/login              → 401 未提供项目 IAM（MODU_PROJECT_DIR）
POST /api/app/<id>/api/auth/login → 404 not found
```

登录都过不去，用户看不到「登录后空壳」。修它要同时动「hub 302 带 app=」「两个解析器读注入值」
「多应用注册 app 前缀的 auth 路由」三处，属于另一条（§5）。

## 5. 遗留（另立一条，不在本次范围）

1. **多应用 appId 贯穿**：hub 302 追加 `&app=`；`resolveConfigEndpoint` / `resolveServerUrl`
   兜底读 `window.__MODU_APP_ID__`（与 `spec/expr.ts`、`preview.tsx` 已有读法一致）；
2. **多应用登录路径**：注册 `/api/app/:appId/api/auth/login`（或前端在 appId 存在时统一走前缀）；
3. 多应用下的数据/命令同样落在裸 `/api/*`（只在单应用注册），与第 1 条同批修。

## 6. 不做

- 不把配置端点改成「回环 + 通配 `*`」：那等于公开一个跨站可读的配置面；
- 不给 hub 加写能力、不在 hub 侧缓存配置（只读边界，窄例外 4）；
- 不为这个 bug 造配置 watch / 轮询 / 运行期重灌；
- 不改 DSL 渲染与物料（复核证据：配置 200 时页面正常渲染，DSL 侧无缺陷）。
