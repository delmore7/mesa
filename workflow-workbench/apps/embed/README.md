# @workflow/embed

Web Component wrapper for Workflow Workbench. It renders the desktop workbench
in an iframe and passes configuration through `postMessage` — the Bearer token
is never placed in a URL or an HTML attribute. Mobile hosts should embed or link
the separate H5 app instead of squeezing the desktop UI.

## Build

```bash
npm run build -w @workflow/embed
```

Output: `apps/embed/dist/workflow-embed.js` (ES module, 2.5 kB, no source map).

## Usage

```html
<script type="module" src="/workflow-embed.js"></script>

<workflow-workbench
  id="workflow"
  src="http://localhost:5175/?embed=1"
  api-base="http://localhost:8080"
  height="720px"
  title="审批中心"
></workflow-workbench>

<script>
  const workflow = document.getElementById("workflow");
  workflow.token = session.token; // JS property, not an attribute
  workflow.addEventListener("workflow-ready", () => {
    console.log("workbench ready");
  });
</script>
```

Attributes:

| Attribute | Required | Description |
| --- | --- | --- |
| `src` | yes | Workbench URL. `?embed=1` is added automatically. |
| `api-base` | no | workflow-server base URL passed to the iframe. |
| `height` | no | CSS height, default `720px`. |
| `title` | no | iframe accessible title. |

Properties/events:

- `token` (string): bearer token, sent via `postMessage` after `workflow:embed-ready`.
- `workflow-ready` (CustomEvent): fired after the token is validated and the workbench bootstrapped.
- `workflow-error` (CustomEvent, `detail.message`): token rejected or embed bootstrap failed.

## Embed mode

The workbench hides its sidebar, header and auth gate when `?embed=1` is present.
It waits for a `workflow:configure` message from `window.parent`, applies the
API base and token, bootstraps, then posts `workflow:ready` back.

## Demo

```bash
npm run embed:demo   # http://127.0.0.1:5181/
```

## Security notes

- Use HTTPS for both host and workbench in production.
- Pass short-lived, audience-scoped tokens via the `token` property only.
- The host controls the iframe; still restrict `frame-src` in CSP to trusted
  workbench origins.
- The iframe has `referrerpolicy="no-referrer"` and only the permissions it needs.
