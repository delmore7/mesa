/**
 * 菜单管理（系统管理骨架）：只做编排。
 *
 * 主体（筛选/编辑/漂移）在 MenusBody.tsx；本文件只留权限门与入口。
 */
import type { ReactElement } from "react";

import { SystemSectionGate } from "../../../components/system-kit/gate.tsx";
import { MenusBody } from "./MenusBody.tsx";

export function MenusSection(): ReactElement {
  return (
    <SystemSectionGate section="menus">
      <MenusBody />
    </SystemSectionGate>
  );
}
