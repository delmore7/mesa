# 平台形态与嵌入：postMessage 详解（面向非前端读者）

> 状态：✅ iframe 方案已实现；**契约层已守、端到端未进门禁**——`npm run verify:shell` F 段钉
> 「未显式配置宿主即禁用桥（不收不发）/ `targetOrigin` 绝不回 `*` / `embed.ts` 的守卫点位」，
> 但「宿主页面 + iframe 双窗口真收发八类消息」尚无浏览器门禁（📋，登记在 AGENTS.md §七 断言表）
> 相关代码：`packages/core/src/micro/embed.ts`、`packages/core/src/micro/embedBridge.ts`、
> `packages/core/src/components/EmbedModal.tsx`、`docs/archive/embedding.md`（📦 旧方案）

---

## 1. 为什么需要「嵌入」

modu 有两种被使用的形态：

1. **独立运行**：自己带菜单、顶栏、路由，直接访问。
2. **被嵌入**：作为子页面挂在别的系统里（比如你们现有的 Vue 主应用），用户在主应用里点菜单，内容区显示 modu 的某个页面。

第二种就需要**跨页面通信**：主应用要能控制 modu（切页面、传 token、强制只读），modu 也要能通知主应用（加载好了、路由变了、内容多高）。

## 2. 浏览器的限制：同源策略

浏览器规定：**不同源**（协议 + 域名 + 端口任一不同）的页面，不能互相访问 DOM、不能互相调用 JS 函数。

所以主应用不能直接 `iframe.contentWindow.某个函数()`，modu 也不能直接改父页面的菜单。

## 3. postMessage 是什么

`postMessage` 是 HTML5 提供的**跨窗口消息通道**，是绕过同源策略的**唯一官方方式**。

打个比方：

- 两个页面是两个房间，中间有堵墙（同源策略）。
- `postMessage` 是墙上的**传话筒**：只能递纸条（传数据），不能进对方房间（碰 DOM/变量）。
- 正因为只能递纸条，所以它是安全的——递进来的内容要自己判断可不可信。

### 3.1 发送

```js
// 语法：目标窗口.postMessage(消息, 目标源)
// 目标窗口可以是 iframe.contentWindow（父发给子），也可以是 window.parent（子发给父）

// 父窗口给 iframe 里的 modu 发"跳转到组织页"
iframe.contentWindow.postMessage(
  { type: "oct-modu:navigate", to: "/org" },   // 消息：任意可序列化数据
  "https://modu.example.com"                    // 目标源：只有这个源的页面能收到
);
```

### 3.2 接收

```js
window.addEventListener("message", (event) => {
  // event.origin —— 谁发的（必须校验！）
  // event.data   —— 消息内容
  // event.source —— 发送方窗口引用（可以用来回复）
  
  if (event.origin !== "https://host.example.com") return;  // 白名单校验
  if (event.data?.type === "oct-modu:navigate") {
    location.hash = event.data.to;
  }
});
```

### 3.3 四个要素

| 要素 | 含义 | 注意 |
|---|---|---|
| **发给谁** | 目标窗口引用 | `iframe.contentWindow` 或 `window.parent` |
| **发什么** | 消息体 | 必须可结构化克隆（对象/数组/字符串/数字，不能传函数） |
| **谁能收** | `targetOrigin` | **不要写 `*`**，否则任何窗口都能收到 |
| **谁发的** | 接收端 `event.origin` | **必须校验**，否则可被伪造 |

## 4. modu 的协议（已实现）

代码：`src/micro/embed.ts`。消息类型统一 `oct-modu:` 前缀，避免和其他库冲突。

| 方向 | type | 载荷 | 用途 |
|---|---|---|---|
| 子→父 | `oct-modu:ready` | `{ path }` | 子应用就绪 |
| 子→父 | `oct-modu:route-change` | `{ path }` | 子应用路由变化 |
| 子→父 | `oct-modu:height` | `{ height }` | 内容高度（宿主据此调 iframe 高度） |
| 子→父 | `oct-modu:error` | `{ error }` | 异常上报 |
| 父→子 | `oct-modu:navigate` | `{ to }` | 让子应用跳路由 |
| 父→子 | `oct-modu:readonly` | `{ value: boolean }` | 强制只读 |
| 父→子 | `oct-modu:theme` | `{ value: "light"\|"dark" }` | 主题切换 |
| 父→子 | `oct-modu:env` | `{ env: Record<string,string> }` | 注入运行时环境 / 短期 token |

> **2026-11-05 追平**：这张表一度是「八类都承诺了、代码只发七类」——`oct-modu:error` 在注释与文档里
> 存在，全仓**零发射点**（iframe 里白屏时宿主什么也收不到）。现已实现：`installErrorReporter()` 监听
> `error` / `unhandledrejection` 并经 `postToHost` 上报错误摘要，安装在桥策略判定**之后**
> （未配置宿主来源时不收也不发，v2.11 ⑥）。类型清单收进 `embed.ts` 的
> `EMBED_CHILD_TO_HOST` / `EMBED_HOST_TO_CHILD`（单一事实源），`verify:shell` F 段逐个核发射/接收点位。
> 仍未做的是「双窗口真收发」的浏览器门禁（📋，见本页头部与 docs/README §5）。

### 4.1 宿主侧最小接入代码（Vue 示例）

```vue
<template>
  <iframe ref="frame" :src="moduUrl" style="width:100%;border:0" />
</template>

<script setup>
import { ref, onMounted } from "vue";

const frame = ref(null);
const moduUrl = "https://modu.example.com/?embed=1#/org";

function send(msg) {
  frame.value?.contentWindow?.postMessage(msg, "https://modu.example.com");
}

onMounted(() => {
  window.addEventListener("message", (e) => {
    if (e.origin !== "https://modu.example.com") return;
    switch (e.data?.type) {
      case "oct-modu:ready":
        // 子应用就绪：注入 token、设定只读
        send({ type: "oct-modu:readonly", value: true });
        send({ type: "oct-modu:env", env: { MODU_PG_TOKEN: shortLivedToken } });
        break;
      case "oct-modu:height":
        frame.value.style.height = `${e.data.height}px`;
        break;
      case "oct-modu:route-change":
        // 同步主应用菜单高亮
        break;
    }
  });
});
</script>
```

## 5. 安全要点（务必遵守）

1. **校验 `event.origin`**：modu 用 `VITE_EMBED_PARENT_ORIGIN` 显式声明**唯一**宿主来源；**未配置 = 整个 postMessage 桥禁用**（只渲染、不收不发），不再是「放行全部」。
2. **`targetOrigin` 不用 `*`**：modu 用 `postTarget()` 取该唯一值；值非法（含逗号的多值、非 origin 形态、`*`）同样视为**桥禁用**并打印一次性告警，**绝不退回 `*`**。
3. **敏感数据不明文**：token 只传「短期 token」，不传长期密钥；`appid/secret` 只在服务端。
4. **CSP / X-Frame-Options**：modu 侧不要设 `X-Frame-Options: DENY`，否则无法被嵌入。
5. **同源 iframe 共享 sessionStorage**：modu 用 `inFrame()` 判断，避免 `embed` 标记泄漏到顶层页面（曾出现过此 bug，已修复）。

**缺省收紧的迁移代价（2026-11-05，AGENTS.md 2.3 v2.11 ⑥，补强铁律 8）**：此前「未配置 = 放行全部 + 回退 `*`」，
等于**默认配置即不安全**——任何把 workbench 产物嵌进自己页面的宿主，在没有显式配置时都在把
路由变化、高度、以及宿主注入 env 的通道敞开。现在这条通道必须显式声明才存在：

- 宿主侧：构建期设 `VITE_EMBED_PARENT_ORIGIN=https://host.example`（单个 origin，不含路径、不含逗号）。
- 未配置的部署：页面照常渲染，只是不与宿主通信（高度自适应、`navigate`/`env` 注入失效）。
- 不做兼容开关：一个「恢复旧行为」的开关等于把洞留着，与收紧的目的相反。

## 6. 微前端选型对照

| 方案 | 子应用 JS 位置 | `window.parent` | postMessage 桥 | 改造量 |
|---|---|---|---|---|
| **iframe** | 独立 window | ✅ ≠ self | ✅ 全功能 | 零 |
| **wujie** | 自建 iframe | ✅ ≠ self | ✅ 可用（高度上报除外） | 零 |
| **micro-app** | 主文档 | ❌ == self | ❌ 失效，用 `microApp.setData` | 中 |
| **qiankun** | 主文档 | ❌ == self | ❌ 失效，用 `initGlobalState` | 高（需生命周期） |

**结论**：优先 iframe（零改造、隔离最强）；需要「同页无缝」用 wujie；micro-app/qiankun 需要为 modu 补一个 `microHostBridge` 实现（用各自框架的通信 API 替换 postMessage）。这是 `docs/architecture.md` 里 P2 的待办项。

## 7. 一句话总结

> postMessage 是「两个页面之间的传话筒」，只能递数据、不能碰对方内部。modu 用它实现「宿主控制子应用」和「子应用汇报状态」，协议已定义好，集成方照着发消息即可。
