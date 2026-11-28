/**
 * 流程/轨迹展示物料（v2.4，materials.md §1）：Timeline / Steps。
 *
 * 纯展示：items 由动作喂（`$state`）或静态声明；物料不发请求、不写状态。
 * 典型用途：操作记录时间线、审批轨迹、工单流转步骤。
 */
import { Steps as AntSteps, Timeline, Typography } from "./ui.ts";

import { defineMaterial } from "../catalog.ts";
import { stepsContract, timelineContract } from "../contracts/layout.ts";

interface TimelineItem {
  title: string;
  description?: string;
  color?: string;
}

export const TimelineMaterial = defineMaterial({
  ...timelineContract,
  impl: ({ props }) => {
    const items = (props.items as TimelineItem[] | undefined) ?? [];
    if (items.length === 0) {
      return <Typography.Text type="secondary">暂无记录</Typography.Text>;
    }
    return (
      <Timeline
        mode="left"
        reverse={Boolean(props.reverse)}
        items={items.map((item) => ({
          children: (
            <>
              <div>{item.title}</div>
              {item.description ? <Typography.Text type="secondary">{item.description}</Typography.Text> : null}
            </>
          ),
          color: item.color ?? "blue",
        }))}
      />
    );
  },
});

interface StepItem {
  title: string;
  description?: string;
  status?: "wait" | "process" | "finish" | "error";
}

export const StepsMaterial = defineMaterial({
  ...stepsContract,
  impl: ({ props }) => {
    const items = (props.items as StepItem[] | undefined) ?? [];
    return (
      <AntSteps
        size={props.size as "default" | "small"}
        current={Number(props.current ?? 0)}
        items={items.map((item) => ({
          title: item.title,
          description: item.description,
          status: item.status,
        }))}
      />
    );
  },
});
