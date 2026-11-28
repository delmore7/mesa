/**
 * Embed 物料实现（M4/L19）：iframe + 宿主侧受控桥。
 * 协议与安全纪律见 `micro/embedHost.ts`（纯函数层，Node 门禁直测）；
 * 本文件只做 React 装配：监听（origin 校验后）ready/height，ready 后按需投凭据。
 */
import { useEffect, useState } from "react";

import { embedContract } from "../contracts/embed.ts";
import { defineMaterial } from "../catalog.ts";
import {
  embedTokenMessage,
  isAllowedOrigin,
  isEmbedReadyMessage,
  readEmbedHeight,
  resolveEmbedToken,
} from "../../micro/embedHost.ts";

export const Embed = defineMaterial({
  ...embedContract,
  impl: ({ props }) => {
    const [height, setHeight] = useState<number | undefined>(undefined);
    // props 在 impl 侧是 Record<string, unknown>（与其他物料同口径）：契约层已保证形状，
    // 这里按窄化取值，不改任何行为。
    const allowDomains = Array.isArray(props.allowDomains) ? (props.allowDomains as string[]) : [];
    const auth = props.auth === "modu-session" ? ("modu-session" as const) : ("none" as const);
    const src = typeof props.src === "string" ? props.src : "";
    const title = typeof props.title === "string" ? props.title : "嵌入页面";
    const initialHeight = typeof props.height === "number" ? props.height : 480;

    useEffect(() => {
      const onMessage = (event: MessageEvent): void => {
        // 逐字 origin 校验：白名单外的事件一个都不消费（不读、不回、不投）
        if (!isAllowedOrigin(event.origin, allowDomains)) return;
        if (isEmbedReadyMessage(event.data)) {
          if (auth === "modu-session") {
            const token = resolveEmbedToken();
            // targetOrigin = 事件来源（已验证的具体 origin），绝不用 *
            if (token) event.source?.postMessage(embedTokenMessage(token), { targetOrigin: event.origin });
          }
          return;
        }
        const reported = readEmbedHeight(event.data);
        if (reported !== null) setHeight(reported);
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    }, [allowDomains, auth]);

    return (
      <iframe
        src={src}
        title={title}
        style={{ width: "100%", height: height ?? initialHeight, border: "1px solid #f0f0f0", borderRadius: 8, background: "#fff" }}
      />
    );
  },
});
