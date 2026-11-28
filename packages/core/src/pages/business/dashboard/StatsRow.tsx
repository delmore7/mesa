/**
 * 四个统计卡：schema 数 / 表视图数 / 可写对象数 / 已生成页面数。
 */
import type { ReactElement } from "react";
import { Card, Col, Row, Statistic } from "antd";
import { DatabaseOutlined } from "@ant-design/icons";

import { catalogStore, useCatalog } from "../../../catalog/catalogStore.ts";
import { useResources } from "../../../lowcode/resourceStore.ts";

export function StatsRow(): ReactElement {
  const catalog = useCatalog();
  const configs = useResources();
  // 统计口径与「各 schema 概览」一致：**排除 mock 示例 schema（demo）**。
  // 否则基础工程会显示「1 个 schema / 3 个对象」，而侧栏与概览里一个 demo 都看不到 ——
  // 数字与可见内容对不上，比数字小更让人困惑。
  const schemas = catalog.schemas.filter((schema) => schema.name !== "demo");
  const tables = catalogStore.allTables().filter((table) => table.schema !== "demo");
  const viewCount = tables.filter((table) => table.kind === "view").length;
  const writableCount = tables.filter((table) => table.writable).length;

  return (
    <Row gutter={16}>
      <Col xs={12} md={6}>
        <Card>
          <Statistic title="已加载 schema" value={schemas.length} prefix={<DatabaseOutlined />} />
        </Card>
      </Col>
      <Col xs={12} md={6}>
        <Card>
          <Statistic title="表 / 视图" value={tables.length} suffix={`/ ${viewCount} 视图`} />
        </Card>
      </Col>
      <Col xs={12} md={6}>
        <Card>
          <Statistic title="服务端可写对象" value={writableCount} />
        </Card>
      </Col>
      <Col xs={12} md={6}>
        <Card>
          <Statistic title="已生成的页面" value={configs.length} />
        </Card>
      </Col>
    </Row>
  );
}
