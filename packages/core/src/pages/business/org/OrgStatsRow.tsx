/**
 * 组织统计行：总数 / 深度 / 三类节点数。
 */
import type { ReactElement } from "react";
import { Card, Col, Row, Statistic } from "antd";
import { ApartmentOutlined } from "@ant-design/icons";

export function OrgStatsRow({
  stats,
}: {
  stats: { total: number; depth: number; roots: number; byType: Array<[string, number]> };
}): ReactElement {
  const countOf = (type: string): number => stats.byType.find(([name]) => name === type)?.[1] ?? 0;

  return (
    <Row gutter={16}>
      <Col xs={12} md={5}>
        <Card size="small">
          <Statistic title="组织总数" value={stats.total} prefix={<ApartmentOutlined />} />
        </Card>
      </Col>
      <Col xs={12} md={5}>
        <Card size="small">
          <Statistic title="层级深度" value={stats.depth} suffix={`/ ${stats.roots} 个根`} />
        </Card>
      </Col>
      <Col xs={12} md={5}>
        <Card size="small">
          <Statistic title="中心区域" value={countOf("中心区域")} />
        </Card>
      </Col>
      <Col xs={12} md={5}>
        <Card size="small">
          <Statistic title="项目公司" value={countOf("项目公司")} />
        </Card>
      </Col>
      <Col xs={12} md={4}>
        <Card size="small">
          <Statistic title="项目" value={countOf("项目")} />
        </Card>
      </Col>
    </Row>
  );
}
