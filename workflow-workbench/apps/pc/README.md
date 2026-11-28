# apps/pc

桌面审批工作台：侧边导航、宽表格、审批中心与 `admin-lite` 控制台。面向鼠标与
宽屏设计，不承担手机布局；窄屏访问时只展示跳转到 H5 的提示。

- Vue 3 + Vite + TypeScript；
- 共享 `@workflow/client`（API、类型、fixtures、标签）与 `@workflow/form-runtime`；
- 组件（`AppSidebar`、`AppHeader`、`DateTable` 等）仅服务桌面端。

```bash
npm run dev:pc        # 代理到 :8080
npm run dev:mock      # VITE_USE_MOCK=true
npm run build:pc
```

Embed 模式通过 `?embed=1` 隐藏侧边栏、页头与登录页，由宿主页面经 `postMessage`
下发 token；窄屏提示在 embed 模式下不显示。
