# workflow-workbench

Open-source desktop workbench, mobile H5 app and runtime form renderer.

- **License**: Apache-2.0
- **Stack**: Vue 3 + Vite + TypeScript, custom design tokens (no UI framework dependency yet)
- **Contract**: consumes the `/api/v1` OpenAPI/JSON Schema contracts owned by `workflow-server`
- **Status**: P1 — shell, inbox, instance detail, timeline, runtime form renderer,
  dictionary labels, person search/labels, person picker, notification center,
  an embedded admin-lite console (providers, notification channels, runtime
  queues), and a Web Component/iframe embed shell with postMessage token handoff.

## Scope

This repository contains the **runtime** UI only:

- desktop workbench (`apps/pc`) with sidebar navigation and wide data views;
- independent mobile app (`apps/h5`) with its own component system, touch
  targets, safe-area layout, bottom sheets and an installable offline shell;
- both apps share the API client, fixtures, labels and form runtime, but no UI
  components — the PC is desktop-only and does not shrink into a phone layout;
- settings page with the organization tree and department member list;
- person picker supports department filtering backed by `/v1/directory/org-units/tree`;
- attachment fields upload through `/v1/attachments`, render stored file names and
  download through an authenticated Blob request (instance visibility enforced);
- instance detail shows an attachment card with the instance's files (size,
  upload time, uploader), upload while running, download, and delete; bytes live
  in the API's configured storage (`local` volume or an S3-compatible store such
  as [Silo](https://github.com/pgsty/silo));
- detail-table fields render configurable columns and editable object-array rows;
- on mobile detail-table rows become nested form cards (one card per row) instead of a horizontal table;
- approval center: todo / initiated / cc / done, instance detail, timeline;
- the start page groups the process library by `category` (`财务类/报销管理` is a
  two-level slash path; a blank category lands in `未分类`): the desktop shows one
  coloured card per 大类, the mobile app an accordion with per-category counts.
  Both walk the definition cursor to the end, so a library larger than one page
  still groups completely;
- runtime form renderer driven by `workflow-form.schema.json`;
- `@workflow/form-runtime` is shared with the closed-source designer preview (live since P5: the studio preview mounts it through a `file:` dependency).

It does **not** contain the process canvas or form canvas. Those live in the
closed-source `workflow-studio` repository.

## Admin lite

`/admin` is visible to `tenant_admin`/`admin` roles. It provides:

- operational overview: instance/task/definition/channel counts, status bars,
  a 14-day started/completed chart, and JSON/CSV metric export;
- provider mode (local/HTTP/hybrid), endpoint, fail-open and connection test;
- notification channel create/list/test/delete for webhook, Feishu, WeCom,
  DingTalk and email gateway;
- outbox and timer status counts with manual drain;
- audit event viewer with action/resource/date filters, CSV/JSON export and
  retention archive (N days).

All writes go through the workflow-server admin APIs and are permission-checked
server-side. Mock mode hides the admin entry.

## Notifications

The header bell aggregates pending tasks and unread CC entries from
`GET /v1/notifications`. Opening an item navigates to the instance; CC items are
marked read first. The panel refreshes on open, every 30 seconds, and when the
signed-in identity changes.

## Deploy

A combined Docker stack builds the API from `../workflow-server` and serves the
workbench through Nginx with same-origin `/v1` proxying:

```bash
docker compose -f deploy/docker-compose.yml up --build
# http://localhost:8088
```

The combined stack serves the desktop app only. For a split deployment, build
each app with `VITE_API_BASE=https://api.example.com` and serve its `dist/` as a
static SPA with history fallback:

```bash
VITE_API_BASE=https://api.example.com VITE_H5_URL=https://m.example.com npm run build:pc
VITE_API_BASE=https://api.example.com npm run build:h5
```

Point `VITE_H5_URL` at the mobile deployment so the desktop narrow-screen hint
can link to it.

The combined stack was built and verified locally with `docker compose up
--build`: the API passed the full smoke suite against PostgreSQL 16, the
Workbench served through Nginx with same-origin `/v1` login, and a
dump/restore drill matched row counts. Use `WORKBENCH_PORT` to avoid a busy
port. An opt-in `backup` profile runs `pg_dump` every day with retention:

```bash
docker compose -f deploy/docker-compose.yml --profile backup up -d
```

Nginx allows 25MB request bodies for attachment uploads.

## H5 mobile app

`apps/h5` is a separately adapted mobile client, not the desktop app at a small
viewport. It has its own `M*` component system (`MNavBar`, `MTabBar`, `MSheet`,
`MButton`, `MToastHost`, …), mobile design tokens and screens:

- mobile workbench with summary, search, todo/initiated/cc/done buckets and
  incremental loading;
- process catalog, start form, instance detail with timeline, fixed action bar
  and bottom sheets for approve/reject/transfer/urge/withdraw/comment;
- profile page with organization tree, member list and logout;
- safe-area insets, `100dvh`, 44px+ touch targets and 16px inputs to avoid iOS
  zoom; content is capped at 560px on tablets.

The app ships a web manifest and a service worker:

- installable as a standalone H5 app (`display: standalone`);
- precaches the app shell and hashed assets;
- navigation falls back to the cached shell when offline;
- API requests are never cached; data still requires workflow-server.

Service worker registration is production-only. Build artifacts include
`manifest.webmanifest`, `icon.svg` and `sw.js`. Serve the H5 build from its own
origin (or a dedicated path configured as Vite `base`) so the absolute
manifest/service-worker URLs resolve.

The desktop app shows a mobile hint on coarse-pointer devices up to 1024px and
on any viewport below 640px, with an optional link to `VITE_H5_URL`; it never
falls back to the desktop layout on phones or tablets.

## Embed

`apps/embed` exposes three Web Components that host the desktop workbench in
an iframe: `<workflow-workbench>` (whole workbench), `<workflow-approval>`
(single instance detail, `instance-id` attribute) and `<workflow-form>` (start
form, `definition-key` attribute). The host sets the `token` property; the
component waits for `workflow:embed-ready`, posts `workflow:configure`, and emits
`workflow-ready` after bootstrap. The token is never put in a URL or attribute.

```bash
npm run embed:build
npm run embed:demo   # http://127.0.0.1:5181/
```

See [`apps/embed/README.md`](apps/embed/README.md) for attributes, CSP and
security notes.

**Embed origin allowlist（生产必配）**：PC 构建时设置
`VITE_EMBED_ALLOWED_ORIGINS=https://host-a,https://host-b`（逗号分隔）后，仅白名单
origin 的父页可通过 postMessage 注入 token；未配置时任意可框架页面均可注入
（控制台有警告），回信始终定向到实际来源 origin 而非 `*`。配合 nginx 的
`Content-Security-Policy: frame-ancestors …` 双层收口（见 `deploy/nginx.conf` 注释）。

## Layout

```text
apps/pc                 desktop workbench (sidebar, wide tables, admin console)
apps/h5                 mobile app + independent M* component system
apps/embed              Web Component + iframe embed shell and demo
packages/client         shared API client, fixtures, types, labels, lookups
packages/form-runtime   JSON Schema + x-wf renderer, validator, rule evaluator
packages/sdk            reserved for the generated client (convergence plan: docs/client-convergence.md)
```

## Running

```bash
npm install
npm run build
npm test
```

Against the demo backend (`workflow-server` on `:8080`):

```bash
VITE_API_BASE=http://localhost:8080 npm run dev:pc
```

Open the UI and paste a dev token from the server:

```bash
npm --prefix ../workflow-server run api:token -- u1
```

Paste it into the auth gate, or seed it in the browser console:

```js
localStorage.setItem("workflow.token", "<token>");
location.reload();
```

Without a backend, run the fixture mode:

```bash
VITE_USE_MOCK=true npm run dev:pc
```

The mobile app is a separate Vite app on port `5185`:

```bash
npm run dev:h5          # live API at http://127.0.0.1:8080
npm run dev:h5:mock     # fixture mode
```

Set `VITE_H5_URL=http://localhost:5185` when running the PC app so its
narrow-screen hint links to the mobile app.

## Form runtime

`packages/form-runtime` renders `jsonSchema` properties using `x-wf` metadata and
`uiSchema.layout` sections. It supports text, textarea, number, date, select,
radio, multiSelect, person and attachment widgets; required/enum/range/date/array
validation; field access (`read` / `edit` / `hidden`); dictionary label
resolution; person search/chips with raw IDs as submitted values; and a safe
comparison-expression evaluator for form rules. Lookup failures degrade to raw
values; the server remains authoritative.

## Browser baseline

- PC: Chromium 130+, Firefox 134+, Safari 26.2+.
- H5: same baseline; older iOS/WebView falls back to server-side rule evaluation.
- The client never decides permissions or final validation.

## Screenshots

`npm run screenshots` reads running dev servers for the desktop app
(`WORKBENCH_URL`, default `http://localhost:5173`) and the H5 app
(`WORKBENCH_H5_URL`, default `http://localhost:5185`) and writes
`docs/screenshots/{desktop-home,instance-detail,mobile-home}.png`. Set
`PLAYWRIGHT_CHROMIUM` if Playwright's bundled Chromium is unavailable.

## Embedding

Custom elements `<workflow-workbench>`, `<workflow-approval>`, `<workflow-form>`
with `api-base` / `token` / `locale` / `theme` props, Shadow DOM isolation and a
`postMessage` bridge for the iframe fallback. Tokens are passed as properties,
never in URLs.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). All commits require a DCO sign-off.
