/**
 * FlowDesigner 物料实现：iframe 承载原生流程设计器 + 受控宿主桥。
 * 协议与安全纪律与 Embed 同一套（`micro/embedHost.ts`），不新增桥语义。
 */
import { useEffect, useState } from "react";

import { flowDesignerContract } from "../contracts/flowDesigner.ts";
import { defineMaterial } from "../catalog.ts";
import { embedTokenMessage, isAllowedOrigin, isEmbedReadyMessage, readEmbedEvent, readEmbedHeight, resolveEmbedToken } from "../../micro/embedHost.ts";

export const FlowDesigner = defineMaterial({
  ...flowDesignerContract,
  impl: ({ props, emit }) => {
    const [height, setHeight] = useState<number | undefined>(undefined);
    const allowDomains = Array.isArray(props.allowDomains) ? (props.allowDomains as string[]) : [];
    const auth = props.auth === "modu-session" ? ("modu-session" as const) : ("none" as const);
    const src = typeof props.src === "string" ? props.src : "";
    const title = typeof props.title === "string" ? props.title : "流程设计器";
    const initialHeight = typeof props.height === "number" ? props.height : 640;

    useEffect(() => {
      const onMessage = (event: MessageEvent): void => {
        if (!isAllowedOrigin(event.origin, allowDomains)) return;
        if (isEmbedReadyMessage(event.data)) {
          if (auth === "modu-session") {
            const token = resolveEmbedToken();
            if (token) event.source?.postMessage(embedTokenMessage(token), { targetOrigin: event.origin });
          }
          return;
        }
        const reported = readEmbedHeight(event.data);
        if (reported !== null) {
          setHeight(reported);
          return;
        }
        // 语义事件（如 saved）：按契约事件名 emit，供 spec 的 events 编排
        const semantic = readEmbedEvent(event.data);
        if (semantic) emit(semantic.name, semantic.payload);
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    }, [allowDomains, auth]);

    return (
      <iframe
        src={src}
        title={title}
        style={{ width: "100%", height: height ?? initialHeight, border: "1px solid #e5e6eb", borderRadius: 10, background: "#fff" }}
      />
    );
  },
});
