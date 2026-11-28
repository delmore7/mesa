/**
 * 用户管理（系统管理骨架）：只做编排。
 *
 * 一功能一目录（docs/requirements/page-layout.md）：
 *   UsersBody       筛选 + 列表编排（P2 从本文件拆出）
 *   UserTable       列表渲染，动作上抛
 *   UserFormModal   新增/编辑表单（角色多选、改密）
 *   useUserActions  写操作（新增/编辑、启停、删除）
 *
 * 数据来自**服务端**（N 卡 A1：账号归 `.modu/iam.json`，写经 `PUT /api/system/iam`，
 * 口令经 `PUT /api/system/users/:id/credential`）。页面只认 store，不认端点。
 */
import type { ReactElement } from "react";

import { SystemSectionGate } from "../../../components/system-kit/gate.tsx";
import { UsersBody } from "./UsersBody.tsx";

export function UsersSection(): ReactElement {
  return (
    <SystemSectionGate section="users">
      <UsersBody />
    </SystemSectionGate>
  );
}
