/**
 * 系统管理骨架 · 数据库结构（版本化 DDL）。
 *
 * 为什么是「版本数组」而不是单个建表脚本：
 *  - 老库要能升级：`db.ts` 读 `modu_sys_meta.schema_version`，只跑比它新的版本；
 *  - 每个版本一个事务，失败即回滚，不留半张表；
 *  - **只能追加，不能改历史版本** —— 改历史版本会让已升级的库与新库结构漂移。
 *
 * 表名前缀 `modu_sys_`：即使将来与服务端 PG 同库，也不会与业务表/平台 IAM 表撞名。
 * 归属见 docs/requirements/system-skeleton.md（项目自带骨架，非平台 IAM）。
 */

export interface SchemaMigration {
  version: number;
  description: string;
  /** 可执行多语句；单版本在一个事务内执行 */
  sql: string;
}

export const SCHEMA_MIGRATIONS: SchemaMigration[] = [
  {
    version: 1,
    description: "系统管理骨架：用户 / 角色 / 用户角色 / 菜单 / 字典 / 字典项 / 审计",
    sql: `
      -- 元信息：迁移版本等
      create table if not exists modu_sys_meta (
        key         text primary key,
        value       text not null,
        updated_at  timestamptz not null default now()
      );

      -- 业务账号（本项目的用户，不是平台 IAM 的用户）
      create table if not exists modu_sys_user (
        id            text primary key,
        username      text not null unique,
        password_hash text not null,
        nickname      text not null,
        email         text,
        mobile        text,
        org_code      text,
        remark        text,
        status        text not null default 'active' check (status in ('active','disabled')),
        created_at    timestamptz not null default now(),
        updated_at    timestamptz not null default now()
      );

      -- 角色
      create table if not exists modu_sys_role (
        id           text primary key,
        code         text not null unique,
        name         text not null,
        description  text,
        data_scope   text not null default 'own_org'
                     check (data_scope in ('self','own_org','own_org_subtree','tenant','custom')),
        is_builtin   boolean not null default false,
        is_protected boolean not null default false,
        sort         integer not null default 0,
        status       text not null default 'active' check (status in ('active','disabled')),
        created_at   timestamptz not null default now()
      );

      -- 用户 × 角色（双方级联删除：删用户/删角色都不留孤儿行）
      create table if not exists modu_sys_user_role (
        user_id text not null references modu_sys_user(id) on delete cascade,
        role_id text not null references modu_sys_role(id) on delete cascade,
        primary key (user_id, role_id)
      );

      -- 骨架菜单注册表（不是业务菜单：业务菜单来自 menus.json）
      create table if not exists modu_sys_menu (
        id              text primary key,
        parent_id       text references modu_sys_menu(id) on delete cascade,
        code            text not null,
        title           text not null,
        kind            text not null default 'page' check (kind in ('group','page','link')),
        path            text,
        icon            text,
        permission_code text,
        sort            integer not null default 0,
        visible         boolean not null default true,
        updated_at      timestamptz not null default now(),
        unique (parent_id, code)
      );
      create index if not exists modu_sys_menu_parent_idx on modu_sys_menu(parent_id);

      -- 数据字典（类型级）
      create table if not exists modu_sys_dict (
        id          text primary key,
        code        text not null unique,
        name        text not null,
        description text,
        status      text not null default 'active' check (status in ('active','disabled')),
        created_at  timestamptz not null default now()
      );

      -- 字典项（值级）
      create table if not exists modu_sys_dict_item (
        id        text primary key,
        dict_code text not null references modu_sys_dict(code) on delete cascade on update cascade,
        value     text not null,
        label     text not null,
        color     text,
        sort      integer not null default 0,
        status    text not null default 'active' check (status in ('active','disabled')),
        unique (dict_code, value)
      );
      create index if not exists modu_sys_dict_item_dict_idx on modu_sys_dict_item(dict_code);

      -- 审计：只增不改（没有 update/delete 端点）
      create table if not exists modu_sys_audit (
        id         bigserial primary key,
        actor      text not null,
        action     text not null,
        entity     text not null,
        entity_id  text,
        detail     jsonb,
        created_at timestamptz not null default now()
      );
      create index if not exists modu_sys_audit_created_idx on modu_sys_audit(created_at desc);
    `,
  },
];

/** 当前最新版本（= 迁移数组最后一项；新增版本时只追加） */
export const LATEST_SCHEMA_VERSION = SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.length - 1]!.version;

/** 库名：按应用隔离（同一个浏览器承载多个项目时互不干扰） */
export function databaseName(appId: string): string {
  const safe = String(appId ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return `modu-system-${safe || "default"}`;
}
