# 把 Oct Modu 嵌入既有 Vue 应用

> 状态：📦 **已被 [requirements/embedding.md](../requirements/embedding.md) 取代（2026-11-01）**｜仅作历史快照，勿照抄：本页协议表少 `error`/`env` 两条消息、`4188` 端口与 `embed-demo.html` 两个验证入口均已失效；现行协议与验证方式以新文档为准。
> 平台侧已内置：组织架构页 / 低码工作台里的「嵌入」按钮会直接生成
> `?embed=1#/<path>` 地址与 iframe 片段（见 `src/components/EmbedModal.tsx`；studio 侧入口已随 headless 收敛删除，见 [requirements/headless-studio.md](../requirements/headless-studio.md)）。

## TL;DR

| 场景 | 推荐 | 理由 |
| --- | --- | --- |
| 想最快上线、隔离优先、不引入微前端复杂度 | **iframe + 同源部署 + `?embed=1`** | 零样式/JS 冲突，Vue 侧只加一个组件；postMessage 桥全功能可用（已端到端验证） |
| 要「同页无缝」+ 未来多个子应用统一治理 | **wujie** | modu 侧几乎零改造，hash 路由友好，Dom 合并但 JS 在 iframe 里跑 |
| 团队已统一 micro-app | micro-app | 需处理 `router-mode` / `shadowDOM`，且 postMessage 桥失效，要改用 `microApp` 数据通道 |
| 团队已统一 qiankun | qiankun | **需要改 modu 入口**（导出生命周期），成本最高 |
| 只要一个入口，能接受整页跳走 | 菜单外链 | 最省事，但脱离 Vue 框架与菜单 |

## 一、核心问题：微前端下 Vue 应用是不是子应用？

**不是。** 判定标准只有一条：**谁被谁加载并挂载**。

| 角色 | 判定 | 在本方案中 |
| --- | --- | --- |
| 基座 / 主应用 | 提供容器、菜单、路由；调用 `start()` / `registerMicroApps()` | **Vue 应用**（引入 SDK 不等于变成子应用，它不被任何人挂载） |
| 子应用 | 被基座加载并挂载：暴露 `bootstrap/mount/unmount`，或被 `<micro-app>` / `<WujieVue>` 标签加载 | **Oct Modu** |

只有当**反过来让 modu 当基座**去加载 Vue 页面时，Vue 才成为子应用（一般不是你要的）。
qiankun 要求基座也改造（`registerMicroApps` + `start()` + 容器 div），但它要求的生命周期是给**子应用**的
—— 这恰好说明基座 ≠ 子应用。

## 二、三种「URL 即子应用」的框架，机制其实不同（选型关键）

| | iframe | wujie | micro-app | qiankun |
| --- | --- | --- | --- | --- |
| 子应用 JS 运行位置 | 独立 window/document | wujie 自建 iframe | **主文档**（proxy sandbox） | **主文档**（sandbox） |
| 子应用 DOM 位置 | 自己的 document | WebComponent（可 shadow） | 主文档 custom element | 主文档 |
| `window.parent !== window` | ✅ | ✅ | ❌（等于自身） | ❌ |
| 本平台的 postMessage 桥 | ✅ 全功能 | ✅（高度上报除外，见下） | ❌ 失效，用 `microApp` 数据通道 | ❌ 失效，用 `initGlobalState`/props |
| 样式隔离 | 最强（天然） | 强（shadow DOM） | 中 | 中 |
| 需要 modu 改入口 | 不需要 | 不需要 | 不需要 | **需要（生命周期）** |
| 跨域加载 | 不需要 CORS | 需要可 fetch | 需要可 fetch | 需要可 fetch |

> 本平台的桥（`src/micro/embed.ts`）通过 `window.parent.postMessage` 工作，
> 且在不存在父窗口时会自动静默 —— 所以在 micro-app / qiankun 里不会报错，只是不起作用，需要换用框架自身的通信 API。

## 三、与框架无关的部署前提

1. **`/rest/v1` 反代必须挂在 modu 自己的 origin 下**（supabase-js 固定请求 `<baseUrl>/rest/v1`）。
   若 modu 与 Vue 同源同域但不同路径，注意 nginx 的 location 优先级。
   替代方案：构建时把 `VITE_SUPABASE_URL` 指向一个已带反代的地址。
   *已用真实请求验证：`/modu/` 子路径 + `/rest/v1` 代理 → 200 且有数据。*
2. **子路径部署需 `VITE_BASE`**：`VITE_BASE=/modu/ npm run build`
   （否则产物里的 `/assets/...` 绝对路径会 404；已验证产物变为 `/modu/assets/...`）。
3. **hash 路由 = 静态托管零 rewrite 成本**：宿主不需要为子应用配置 history fallback。
4. **跨域**：iframe 不需要 CORS；wujie / micro-app / qiankun 需要 modu 的 HTML/JS 可被 `fetch`（配 `Access-Control-Allow-Origin`）。
5. **别把自己框住**：modu 侧不要设置 `X-Frame-Options: DENY` 或 CSP `frame-ancestors 'none'`。
6. **通信白名单**：`VITE_EMBED_PARENT_ORIGIN=https://vue.example.com`（逗号分隔）；
   不配置时 postMessage 目标为 `*` 且不校验来源，便于本地联调，生产建议显式配置。

## 四、方案 A：iframe（推荐，已端到端验证）

页面地址：

```
https://modu.example.com/modu/?embed=1#/org              组织架构管理
https://modu.example.com/modu/?embed=1#/ia_csc.region_org 组织表格（低码自动生成）
https://modu.example.com/modu/?embed=1#/ia_csc.ia_cn_plant 进水水质
```

> `embed=1` 放在 `#` **之前**：页面内翻页/筛选重写 hash 查询串时不会丢标记。
> 写成 `#/org?embed=1` 也兼容（会记忆到 sessionStorage），用 `?embed=0` 可显式关闭。

### 通信协议

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| 子 → 父 | `{type:"oct-modu:ready", path}` | 挂载完成 |
| 子 → 父 | `{type:"oct-modu:route-change", path}` | 子应用内路由变化（宿主可同步菜单高亮） |
| 子 → 父 | `{type:"oct-modu:height", height}` | 内容高度，宿主据此设置 iframe 高度 |
| 父 → 子 | `{type:"oct-modu:navigate", to}` | 驱动子应用切页面（无需重载 iframe） |
| 父 → 子 | `{type:"oct-modu:readonly", value}` | 宿主强制只读（叠加在平台只读之上） |
| 父 → 子 | `{type:"oct-modu:theme", value}` | `light` / `dark`（当前仅广播存储） |

### Vue 3 集成组件（可直接复制）

```vue
<!-- components/ModuFrame.vue -->
<template>
  <iframe
    ref="frameRef"
    :src="src"
    title="Oct Modu"
    allow="clipboard-write"
    style="width: 100%; border: 0; display: block"
    :style="{ height: height + 'px' }"
  />
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const props = defineProps({
  /** hash 内的页面路径，如 /org、/ia_csc.ia_cn_plant */
  path: { type: String, default: '/org' },
  /** 追加到 hash 的查询串，如 t=3（选中组织），不带 ? */
  hashQuery: { type: String, default: '' },
  base: { type: String, default: '/modu/' },
  /** 宿主是否强制子应用只读 */
  readOnly: { type: Boolean, default: true },
})

const frameRef = ref(null)
const height = ref(720)
const route = useRoute()
const router = useRouter()

const targetOrigin = window.location.origin
const src = computed(() => {
  const query = props.hashQuery ? `?${props.hashQuery}` : ''
  return `${props.base}?embed=1#${props.path}${query}`
})

const post = (payload) => {
  frameRef.value?.contentWindow?.postMessage(payload, targetOrigin)
}

function onMessage(event) {
  if (event.origin !== targetOrigin) return
  const data = event.data
  if (!data || typeof data.type !== 'string') return
  if (data.type === 'oct-modu:height') {
    height.value = Math.max(480, data.height)
  } else if (data.type === 'oct-modu:route-change') {
    // 把子应用路由同步到 Vue Router（刷新/前进后退可复现）
    router.replace({ query: { ...route.query, modu: data.path.replace(/^\//, '') } })
  }
}

onMounted(() => {
  window.addEventListener('message', onMessage)
  // 首屏 ready 后再下发一次只读，避免宿主设置丢失
  setTimeout(() => post({ type: 'oct-modu:readonly', value: props.readOnly }), 800)
})
onBeforeUnmount(() => window.removeEventListener('message', onMessage))

// 双向：Vue 侧切换页面 -> 通知子应用（不重载 iframe）
watch(() => [props.path, props.hashQuery], () => {
  post({ type: 'oct-modu:navigate', to: `${props.path}${props.hashQuery ? `?${props.hashQuery}` : ''}` })
})
watch(() => props.readOnly, (value) => post({ type: 'oct-modu:readonly', value }))
</script>
```

Vue 路由：

```js
{ path: '/org', component: () => import('@/views/OrgView.vue'),
  meta: { modu: '/org', title: '组织架构' } }
```

```vue
<!-- views/OrgView.vue -->
<template><ModuFrame :path="$route.meta.modu" :hash-query="hashQuery" /></template>
<script setup>
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import ModuFrame from '@/components/ModuFrame.vue'
const route = useRoute()
const hashQuery = computed(() => (route.query.org ? `t=${route.query.org}` : ''))
</script>
```

### 本地验证

启动 modu 后访问 hub 的 `/embed-demo.html`（仿 Vue 主应用壳：左菜单 + 内容区 iframe），
演示菜单驱动路由、自动高度、强制只读。

> ⚠️ 原自动化门禁 `verify:browser` 已随 studio 删除退役；嵌入协议的现行断言在
> `verify:hub`（Origin 校验 / 路径白名单 / 启停边界）与 `verify:surfaces`（单壳裁剪）里。

## 五、方案 B：wujie

```vue
<template>
  <WujieVue
    name="modu"
    :url="url"
    :sync="false"
    :alive="true"
    width="100%"
    height="100%"
    :props="{ readOnly: true }"
  />
</template>

<script setup>
import WujieVue from 'wujie-vue3'
const { bus } = WujieVue
const url = '/modu/?embed=1#/org'

// 宿主 -> 子应用
bus.$emit('modu:navigate', '/ia_csc.ia_cn_plant')
</script>
```

注意点：

- **`:sync="false"`（重要）**：本平台是 hash 路由，若 Vue 宿主自己也用 hash 路由，wujie 的路由同步会与 Vue Router 抢 URL。建议关掉 sync，用 props/事件（或在 Vue 侧用 history 模式时才开启）。
- **高度上报无意义**：wujie 把子应用 DOM 投影到 WebComponent，子应用 iframe 里的布局是空的，`oct-modu:height` 会报一个很小的值。请让容器 `height="100%"` 并给固定/弹性高度，**不要**依赖自动高度。
- **postMessage 桥仍可用**：子应用 JS 确实跑在 iframe 里，`window.parent` 是宿主窗口；但更推荐 wujie 的 `bus` / `props`（与框架生命周期绑定，重载后更可靠）。
- antd 弹层：wujie 默认 shadow DOM 下，antd 的 Modal/Dropdown 会挂到子应用 document.body。若发现弹层被裁剪，用 `:shadowDOM="false"` 或给 antd 配置 `getPopupContainer`。

## 六、方案 C：micro-app

```html
<micro-app
  name="modu"
  url="/modu/?embed=1#/org"
  baseroute="/modu"
  router-mode="search"
  disableSandbox="{{false}}"
  iframe="{{false}}"
  style="width:100%;height:100%"
></micro-app>
```

```js
// 主应用入口
import microApp from '@micro-zoe/micro-app'
microApp.start()

// 宿主 -> 子应用（postMessage 桥在此方案下无效）
microApp.setData('modu', { navigateTo: '/ia_csc.ia_cn_plant' })
```

注意点：

- **`router-mode="search"`**：官方推荐用于 hash 路由的子应用（否则子应用 hash 变化不会被正确处理）。
- **`window.parent === window`**：子应用 JS 在主文档 sandbox 中运行，本平台的 `oct-modu:*` 桥**不会生效**（代码会自动静默）。请在 modu 侧用 `window.microApp.getData()` / `addDataListener` 对接，或直接依赖 URL。
- **样式**：v1 默认开启样式隔离/`shadowDOM`。antd v5 的 CSS-in-JS 动态样式注入 `document.head`，可能穿透隔离导致与 Vue 侧样式互相影响；建议 `shadowDOM="{{false}}"` + antd `StyleProvider`/`prefixCls` 做前缀隔离。
- 跨域时 `url` 需为可 fetch 的地址并配好 CORS。

## 七、方案 D：qiankun

qiankun **不能**把一个未改造的 SPA 直接当子应用：它需要子应用导出生命周期。
modu 侧需要新增一个入口（`vite-plugin-qiankun` 或手写）：

```ts
// src/micro/qiankun.ts（示意）
let root: Root | undefined
function render(props: { container?: HTMLElement } = {}) {
  const el = props.container ? props.container.querySelector('#root') : document.getElementById('root')
  root = createRoot(el!)
  root.render(<App />)
}
if (!(window as any).__POWERED_BY_QIANKUN__) render()
export async function bootstrap() {}
export async function mount(props: any) { render(props) }
export async function unmount() { root?.unmount() }
```

代价与注意点：

- 需要把 `main.tsx` 改成「独立运行 + 被 qiankun 加载」双模式，并且 **mount/unmount 要幂等**（qiankun 会反复挂载）。
- 官方建议子应用使用 **history 路由**；本平台是 hash 路由，能跑但路由同步能力受限，且需要服务端 history fallback。
- 样式：antd v5 的动态样式与 qiankun 的 `experimentalStyleIsolation` 配合不佳，建议用 antd `StyleProvider` + `prefixCls` 做真正的样式前缀隔离。
- 通信走 `initGlobalState` / props，而不是 postMessage。

**结论**：除非公司已统一 qiankun，否则为「嵌入一个页面」付这个改造成本不划算。

## 八、菜单外链

最省事：

```js
{ title: '组织架构', href: 'https://modu.example.com/modu/?embed=1#/org', target: '_blank' }
```

代价：整页跳走，脱离 Vue 的菜单/导航框架（你也提到了这一点）。适合「打开管理平台」这类入口，不适合嵌到内容区。

## 九、排错清单

| 现象 | 原因 / 处理 |
| --- | --- |
| 嵌入后页面空白、控制台 `Failed to fetch` | 跨域微前端未配 CORS；或 `X-Frame-Options: DENY` |
| 数据接口 404（页面框架在但没数据） | modu 所在 origin 下没有 `/rest/v1` 反代；或 `VITE_SUPABASE_URL` 指错 |
| 出现两个侧边栏 | 地址漏了 `?embed=1` |
| 翻页后侧边栏又出来了 | 用了 `#/x?embed=1` 且被列表页重写；改用 `?embed=1#/x` |
| 资源 404（子路径部署） | 构建时未设 `VITE_BASE=/modu/` |
| iframe 出现双滚动条 | 未处理 `oct-modu:height`；或宿主给 iframe 设了固定高度 |
| 宿主菜单高亮不同步 | 未监听 `oct-modu:route-change` |
| 在 micro-app/qiankun 里 `oct-modu:*` 无反应 | 子应用 JS 在主文档运行，`window.parent === window`；改用框架自带通信 |
