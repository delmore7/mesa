# apps/h5

独立适配的移动审批应用。不是桌面端在窄屏下的响应式压缩版：布局、导航、交互
与组件体系都按触屏和单手操作设计，与 `apps/pc` 不共享任何 UI 组件。

## 开发

```bash
npm run dev:h5        # http://localhost:5185，代理到 :8080
npm run dev:h5:mock   # VITE_USE_MOCK=true，使用内置 fixtures
npm run build:h5
```

`VITE_API_BASE` 未设置时请求同源 `/v1`；生产构建关闭 source map。

## 页面

- `/home/:bucket` — 工作台：汇总、搜索、待办 / 我发起 / 抄送 / 已完成；
- `/definitions` — 流程目录，支持按名称/分类/描述搜索；
- `/start/:key` — 发起表单，底部固定提交栏与服务端错误回填；
- `/instances/:id` — 详情、时间线、同意/驳回/转交/催办/撤销/评论；
- `/me` — 身份信息、组织架构、成员列表、退出登录。

## 组件体系

移动专属组件位于 `src/components/`（`M` 前缀）：

- `MNavBar`、`MTabBar`、`MSheet`、`MButton`、`MAvatar`、`MStatusTag`；
- `MToastHost` + `useToast`、`MEmpty`、`MError`、`MIcon`、骨架屏；
- `styles/tokens.css` 定义移动色板、圆角与安全区变量；
- `styles/form-mobile.css` 调整共享 `@workflow/form-runtime` 在触屏上的密度；
- 明细列表字段在 640px 以下每行渲染为一张嵌套表单卡片（含行号、删除和字段标签）。

约束：安全区内边距、`100dvh`、44px 以上触控目标、输入框 16px（避免 iOS
自动缩放）、底部固定操作栏、最大 560px 居中壳。

## 共享边界

`@workflow/client` 提供 API 客户端、类型、fixtures、字典/人员 lookup 与标签；
`@workflow/form-runtime` 提供表单渲染。二者不含布局或视觉组件，避免 PC 与
H5 的交互模型互相牵制。

## PWA

`public/manifest.webmanifest` 与 `public/sw.js` 提供独立安装与离线壳；
service worker 只缓存应用壳，`/v1/` 与 `/api/` 请求永不缓存。生产环境请将
H5 部署在独立源（或配置 Vite `base` 的专用路径），以便绝对路径资源正确解析。
