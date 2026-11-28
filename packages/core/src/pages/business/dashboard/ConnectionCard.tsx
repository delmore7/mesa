/**
 * 连接信息卡：地址、接入方式、schema、写入开关、行数上限、鉴权状态。
 */
import type { ReactElement } from "react";
import { Button, Card, Descriptions, Space, Tag, Typography } from "antd";
import { ApiOutlined } from "@ant-design/icons";

import { catalogStore, useCatalog } from "../../../catalog/catalogStore.ts";
import { appConfig } from "../../../config.ts";
import { useCurrentUser } from "../../../iam/store.ts";
import { getToken, isServerMode } from "../../../server/config.ts";

/** 服务端模式的「当前登录人」在 JWT 里（本地 iamStore 不持有），只读 username 一栏，不碰凭据 */
function jwtUsername(token?: string): string | undefined {
  if (!token) return undefined;
  try {
    const payload = token.split(".")[1];
    if (!payload) return undefined;
    const json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { username?: unknown };
    return typeof json.username === "string" ? json.username : undefined;
  } catch {
    return undefined;
  }
}

export function ConnectionCard(): ReactElement {
  const catalog = useCatalog();
  const currentUser = useCurrentUser();

  return (
    <Card title={<Space><ApiOutlined />连接信息</Space>} size="small">
      <Descriptions size="small" column={{ xs: 1, md: 2 }} bordered>
        <Descriptions.Item label="PostgREST 地址">
          <Typography.Text copyable code>
            {appConfig.pgUrl}
          </Typography.Text>
        </Descriptions.Item>
        <Descriptions.Item label="接入方式">
          {appConfig.viaProxy ? "同源代理（vite proxy）" : "浏览器直连（CORS）"}
        </Descriptions.Item>
        <Descriptions.Item label="db-schemas">
          {catalogStore.getSchemaNames().map((schema) => (
            <Tag key={schema} color={catalog.errors[schema] ? "red" : "blue"}>
              {schema}
            </Tag>
          ))}
        </Descriptions.Item>
        <Descriptions.Item label="默认 schema">{appConfig.defaultSchema}</Descriptions.Item>
        <Descriptions.Item label="写入开关">
          <Tag color={appConfig.allowWrite ? "red" : "green"}>
            {appConfig.allowWrite ? "允许写入" : "只读（拦截写操作）"}
          </Tag>
        </Descriptions.Item>
        <Descriptions.Item label="单次最大行数">{appConfig.maxRows}</Descriptions.Item>
        <Descriptions.Item label="元数据加载时间">
          {catalog.loadedAt ? new Date(catalog.loadedAt).toLocaleString() : "—"}
        </Descriptions.Item>
        <Descriptions.Item label="请求鉴权">
          {(() => {
            const serverUser = isServerMode() ? jwtUsername(getToken()) : undefined;
            if (serverUser) return `已登录：${serverUser}（Bearer JWT）`;
            if (currentUser) return `已登录：${currentUser.nickname || currentUser.username}（${currentUser.username}）`;
            return appConfig.token ? "已注入 Bearer Token（匿名访问）" : "无（匿名访问）";
          })()}
        </Descriptions.Item>
      </Descriptions>
      <Space style={{ marginTop: 12 }}>
        <Button onClick={() => void catalogStore.load(true)}>重新加载元数据</Button>
        {/*
          「打开查询 Playground」按钮已删（2026-11-11）：它是配置台的调试页，随 studio 在
          2026-11-01 删除，源码里还留着一句 `applyHref("#/playground")` —— 点进 dead 提示页。
          要看真表结构，走 `npm run modu -- check --project <项目目录>` 或项目里的 `.modu/models.json`。
        */}
      </Space>
    </Card>
  );
}
