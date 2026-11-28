/**
 * 配置审计（系统管理骨架 · 第五面）：只做编排。
 *
 * 主体在 AuditBody.tsx；本文件只留权限门与入口。
 */
import type { ReactElement } from "react";

import { SystemSectionGate } from "../../../components/system-kit/gate.tsx";
import { AuditBody } from "./AuditBody.tsx";

export function AuditSection(): ReactElement {
  return (
    <SystemSectionGate section="audit">
      <AuditBody />
    </SystemSectionGate>
  );
}
