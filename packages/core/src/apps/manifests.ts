/**
 * 内置应用清单（种子种出的三棵树）。
 *
 * 三个应用**共用同一份代码与同一次构建**，只是场景绑定不同：
 *   org     · 组织管理：组织架构树 + 平台治理（菜单/权限/低码工作台）
 *   vehicle · 车辆监管：13 万条车辆抓拍 + 人员抓拍 + 告警
 *   water   · 水质监测：26 万条进水超标记录 + 指标/阈值配置 + 趋势视图
 *
 * 真实部署时这些 manifest 可以来自后端或 JSON 文件（见 docs/architecture.md 的 ConfigSource）。
 */
import type { AppManifest } from "./types.ts";

export const APPS: AppManifest[] = [
  {
    version: 1,
    id: "org",
    title: "组织管理平台",
    logo: "🏢",
    accentColor: "#1677ff",
    defaultRoute: "/org",
    features: [
      "dashboard",
      "org",
      "pages",
      "handbook",
      "datasources",
      "explorer",
      "builder",
      "menu",
      "permissions",
      "playground",
      "iam",
      "ai",
      "workspace",
      // 项目自带系统管理骨架（用户/角色/菜单/字典，PGlite）；内置演示应用里也给出入口
      "system",
    ],
    schemas: ["public", "ia_csc"],
    resources: {
      include: [
        "^ia_csc\\.region_(org|user)$",
        "^ia_csc\\.ia_(cn_plant|file_attachment)$",
        "^public\\..+$",
        "^demo\\..+$",
      ],
      exclude: ["^public\\.casbin_rule$"],
    },
    description: "组织架构、菜单与权限治理；平台配置与查询能力的管理侧",
  },
  {
    version: 1,
    id: "vehicle",
    title: "车辆监管平台",
    logo: "🚚",
    accentColor: "#13c2c2",
    defaultRoute: "/ia_csc.vehicle_capture",
    features: ["pages", "handbook", "datasources", "explorer", "playground", "ai", "workspace", "system"],
    schemas: ["ia_csc"],
    resources: {
      include: ["^ia_csc\\.(vehicle_.*|person_capture)$", "^demo\\..+$"],
    },
    description: "车辆抓拍、白名单、告警历史与人员抓拍；13 万级数据的只读监管视图",
  },
  {
    version: 1,
    id: "water",
    title: "水质监测平台",
    logo: "💧",
    accentColor: "#722ed1",
    defaultRoute: "/ia_csc.inlet_exceed_record",
    features: ["pages", "handbook", "datasources", "explorer", "playground", "ai", "workspace", "system"],
    schemas: ["ia_csc"],
    resources: {
      include: [
        "^ia_csc\\.(ia_.*|inlet_.*|outlet_.*|outwater_log|v_.*|view_.*|v_threshold.*)$",
        "^demo\\..+$",
      ],
      exclude: ["^ia_csc\\.ia_file_attachment$"],
    },
    description: "进水/出水超标记录、指标阈值与预警配置；26 万级数据的只读监测视图",
  },
];

export const DEFAULT_APP_ID = "org";

export function findApp(id: string | undefined): AppManifest | undefined {
  if (!id) return undefined;
  return APPS.find((app) => app.id === id);
}
