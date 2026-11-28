const DEFAULT_HEIGHT = "720px";
const DEFAULT_TITLE = "Workflow Workbench";

interface ConfigureMessage {
  type: "workflow:configure";
  token: string;
  apiBase?: string;
}

/**
 * iframe 宿主基类：token 经 postMessage 注入（永不进 URL/attribute），
 * 等待 `workflow:embed-ready`、发送 `workflow:configure`、转发 ready/error 事件。
 */
export class WorkflowIframeElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ["src", "height", "api-base", "title"];
  }

  protected iframe: HTMLIFrameElement | null = null;
  private tokenValue = "";
  private readonly onMessage = (event: MessageEvent): void => {
    if (!this.iframe || event.source !== this.iframe.contentWindow) return;
    const data = event.data as { type?: string } | null;
    if (data?.type === "workflow:embed-ready") this.postConfigure();
    if (data?.type === "workflow:ready") {
      this.dispatchEvent(new CustomEvent("workflow-ready", { bubbles: true, composed: true }));
    }
    if (data?.type === "workflow:error") {
      const message = (event.data as { message?: string }).message ?? "嵌入配置失败";
      this.dispatchEvent(
        new CustomEvent("workflow-error", {
          bubbles: true,
          composed: true,
          detail: { message },
        }),
      );
    }
  };

  get token(): string {
    return this.tokenValue;
  }

  set token(value: string) {
    this.tokenValue = value ?? "";
    this.postConfigure();
  }

  connectedCallback(): void {
    this.render();
    window.addEventListener("message", this.onMessage);
  }

  disconnectedCallback(): void {
    window.removeEventListener("message", this.onMessage);
  }

  attributeChangedCallback(): void {
    if (this.isConnected) this.render();
  }

  /** 子元素覆写：src 属性缺失时的报错文案。 */
  protected missingSrcMessage(): string {
    return "workflow-workbench: 请设置 src 属性";
  }

  /** 子元素覆写：在宿主 src 之上拼接要嵌入的路由。 */
  protected resolveRoute(base: URL): URL {
    return base;
  }

  private render(): void {
    const src = this.resolveSrc();
    if (!src) {
      this.innerHTML = `<p style="font:13px system-ui;color:#d83931">${escapeAttribute(this.missingSrcMessage())}</p>`;
      return;
    }
    const height = this.getAttribute("height") ?? DEFAULT_HEIGHT;
    const title = this.getAttribute("title") ?? DEFAULT_TITLE;
    const root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        :host { display:block; width:100%; }
        iframe { display:block; width:100%; height:${escapeAttribute(height)}; border:0; background:#f6f7f9; }
      </style>
      <iframe
        title="${escapeAttribute(title)}"
        src="${escapeAttribute(src)}"
        referrerpolicy="no-referrer"
        allow="clipboard-write"
        loading="lazy"
      ></iframe>
    `;
    this.iframe = root.querySelector("iframe");
    this.iframe?.addEventListener("load", () => this.postConfigure());
  }

  private resolveSrc(): string | null {
    const raw = this.getAttribute("src")?.trim();
    if (!raw) return null;
    try {
      const base = new URL(raw, document.baseURI);
      if (base.protocol !== "http:" && base.protocol !== "https:") return null;
      const url = this.resolveRoute(base);
      if (!url.searchParams.has("embed")) url.searchParams.set("embed", "1");
      return url.toString();
    } catch {
      return null;
    }
  }

  private postConfigure(): void {
    const frame = this.iframe?.contentWindow;
    const src = this.iframe?.src;
    if (!frame || !src) return;
    const message: ConfigureMessage = {
      type: "workflow:configure",
      token: this.tokenValue,
      apiBase: this.getAttribute("api-base") ?? undefined,
    };
    frame.postMessage(message, new URL(src).origin);
  }
}

/** 完整工作台嵌入。 */
export class WorkflowWorkbenchElement extends WorkflowIframeElement {}

/** 单实例审批详情嵌入（`instance-id` → /instances/{id}）。 */
export class WorkflowApprovalElement extends WorkflowIframeElement {
  static get observedAttributes(): string[] {
    return [...WorkflowIframeElement.observedAttributes, "instance-id"];
  }

  protected missingSrcMessage(): string {
    return "workflow-approval: 请设置 src 与 instance-id 属性";
  }

  protected resolveRoute(base: URL): URL {
    const instanceId = this.getAttribute("instance-id")?.trim() ?? "";
    if (!instanceId) return base;
    const url = new URL(base.toString());
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/instances/${encodeURIComponent(instanceId)}`;
    return url;
  }
}

/** 发起表单嵌入（`definition-key` → /definitions/{key}/start）。 */
export class WorkflowFormElement extends WorkflowIframeElement {
  static get observedAttributes(): string[] {
    return [...WorkflowIframeElement.observedAttributes, "definition-key"];
  }

  protected missingSrcMessage(): string {
    return "workflow-form: 请设置 src 与 definition-key 属性";
  }

  protected resolveRoute(base: URL): URL {
    const definitionKey = this.getAttribute("definition-key")?.trim() ?? "";
    if (!definitionKey) return base;
    const url = new URL(base.toString());
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/definitions/${encodeURIComponent(definitionKey)}/start`;
    return url;
  }
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function define(name: string, ctor: CustomElementConstructor): void {
  if (!customElements.get(name)) customElements.define(name, ctor);
}

define("workflow-workbench", WorkflowWorkbenchElement);
define("workflow-approval", WorkflowApprovalElement);
define("workflow-form", WorkflowFormElement);

declare global {
  interface HTMLElementTagNameMap {
    "workflow-workbench": WorkflowWorkbenchElement;
    "workflow-approval": WorkflowApprovalElement;
    "workflow-form": WorkflowFormElement;
  }
}
