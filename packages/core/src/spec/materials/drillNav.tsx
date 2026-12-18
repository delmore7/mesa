/**
 * DrillNav 物料实现：编译器注入的面包屑/返回/层级提示，只抛出 back/select 事件。
 * 不取数、不读运行时内部状态；真正的路径变化在 drill.back / drill.to 动作里。
 */
import { Breadcrumb, Button, Space, Typography } from "./ui.ts";

import { defineMaterial } from "../catalog.ts";
import { drillNavContract } from "../contracts/drillNav.ts";

interface DrillCrumb {
  title: string;
  depth: number | null;
}

export const DrillNav = defineMaterial({
  ...drillNavContract,
  impl: ({ props, emit }) => {
    const items = Array.isArray(props.items) ? (props.items as DrillCrumb[]) : [];
    const canBack = Boolean(props.canBack);
    const note = typeof props.note === "string" ? props.note : "";
    const showBack = props.showBack !== false;
    return (
      <Space direction="vertical" size={4} style={{ width: "100%" }}>
        <Space wrap align="center" size={8}>
          {showBack ? (
            <Button
              size="small"
              disabled={!canBack}
              onClick={() => emit("back", {})}
              data-drill-action="back"
            >
              返回上一层
            </Button>
          ) : null}
          <Breadcrumb
            items={items.map((item, index) =>
              item.depth === null
                ? {
                    title: (
                      <Typography.Text strong={index === items.length - 1} style={{ whiteSpace: "nowrap" }}>
                        {item.title}
                      </Typography.Text>
                    ),
                  }
                : {
                    title: (
                      <a
                        href="#"
                        data-drill-depth={item.depth}
                        style={{ whiteSpace: "nowrap" }}
                        onClick={(event) => {
                          event.preventDefault();
                          emit("select", { depth: item.depth });
                        }}
                      >
                        {item.title}
                      </a>
                    ),
                  },
            )}
          />
        </Space>
        {note ? (
          <Typography.Text type="secondary" data-drill-note>
            {note}
          </Typography.Text>
        ) : null}
      </Space>
    );
  },
});
