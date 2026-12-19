/**
 * 侧栏图标的名称 → 组件映射.
 *
 * 单独成文件的原因：`menu.ts` 是**纯逻辑**（可在 Node 里跑契约测试），
 * 而图标是 JSX。混在一起会让 `.tsx` 无法被 Node 直接 import
 * （`ERR_UNKNOWN_FILE_EXTENSION`），`verify:shell` 就跑不了。
 */
import type { ReactNode } from "react";
import {
  ApiOutlined,
  AppstoreOutlined,
  BarChartOutlined,
  BgColorsOutlined,
  CarOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  ExperimentOutlined,
  EyeOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  FundOutlined,
  HomeOutlined,
  LockOutlined,
  MenuOutlined,
  MobileOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  TableOutlined,
  TeamOutlined,
} from "@ant-design/icons";

export const ICONS: Record<string, ReactNode> = {
  TableOutlined: <TableOutlined />,
  DatabaseOutlined: <DatabaseOutlined />,
  BarChartOutlined: <BarChartOutlined />,
  CarOutlined: <CarOutlined />,
  ExperimentOutlined: <ExperimentOutlined />,
  FileTextOutlined: <FileTextOutlined />,
  SettingOutlined: <SettingOutlined />,
  TeamOutlined: <TeamOutlined />,
  DashboardOutlined: <DashboardOutlined />,
  ApiOutlined: <ApiOutlined />,
  AppstoreOutlined: <AppstoreOutlined />,
  HomeOutlined: <HomeOutlined />,
  FolderOpenOutlined: <FolderOpenOutlined />,
  RobotOutlined: <RobotOutlined />,
  SafetyCertificateOutlined: <SafetyCertificateOutlined />,
  MenuOutlined: <MenuOutlined />,
  BgColorsOutlined: <BgColorsOutlined />,
  MobileOutlined: <MobileOutlined />,
  FundOutlined: <FundOutlined />,
  EyeOutlined: <EyeOutlined />,
  LockOutlined: <LockOutlined />,
};

/** 取图标；未注册的名字返回 undefined（由调用方决定兜底） */
export function iconOf(name: string | undefined): ReactNode {
  if (!name) return undefined;
  return ICONS[name];
}

/**
 * 取图标，**永远返回一个组件**。
 *
 * 为什么不能省：antd 在折叠态下，对「没有 icon」的菜单项会把标题渲染成
 * 「首字」（`ant-menu-inline-collapsed-noicon`，见 antd/es/menu/MenuItem.js）。
 * 于是「总览」变成「总」、「系统管理」变成「系」—— 实测踩过。
 * 一级菜单必须有图标，折叠后才只有图标。
 */
export function iconOfOrFallback(name: string | undefined): ReactNode {
  return iconOf(name) ?? <AppstoreOutlined />;
}
