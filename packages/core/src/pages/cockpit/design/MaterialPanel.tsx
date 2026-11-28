/** 物料面板：从 catalog 的物料清单添加子元素（第一版不做自由拖拽）。 */
import { useMemo, useState, type ReactElement } from "react";
import { Button, Empty, Input, Space, Tag, Typography } from "antd";

import type { CockpitCatalog } from "../../../cockpit/types.ts";

const CATEGORY_LABEL: Record<string, string> = {
  layout: "布局",
  data: "数据",
  form: "表单",
  action: "动作",
  business: "业务",
  chart: "图表",
};

export function MaterialPanel({
  catalog,
  disabled,
  onAdd,
}: {
  catalog: CockpitCatalog | null;
  disabled?: boolean;
  onAdd: (type: string) => void;
}): ReactElement {
  const [query, setQuery] = useState("");
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const map = new Map<string, CockpitCatalog["materials"]>();
    for (const material of catalog?.materials ?? []) {
      if (
        needle &&
        !`${material.name} ${material.title} ${material.description}`.toLowerCase().includes(needle)
      ) {
        continue;
      }
      const list = map.get(material.category) ?? [];
      list.push(material);
      map.set(material.category, list);
    }
    return [...map.entries()];
  }, [catalog, query]);

  if (!catalog) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有加载物料目录" />;

  return (
    <Space direction="vertical" size={8} style={{ width: "100%" }}>
      <Input.Search
        size="small"
        allowClear
        placeholder="搜索物料"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {groups.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的物料" />
      ) : (
        groups.map(([category, materials]) => (
          <div key={category}>
            <Typography.Text type="secondary" style={{ fontSize: 11 }}>
              {CATEGORY_LABEL[category] ?? category}
            </Typography.Text>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 4 }}>
              {materials.map((material) => (
                <Button
                  key={material.name}
                  size="small"
                  disabled={disabled}
                  title={material.description}
                  onClick={() => onAdd(material.name)}
                >
                  {material.title}
                  <Tag style={{ marginInlineStart: 6 }}>{material.name}</Tag>
                </Button>
              ))}
            </div>
          </div>
        ))
      )}
    </Space>
  );
}
