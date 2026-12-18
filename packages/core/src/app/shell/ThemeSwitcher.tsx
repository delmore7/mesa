/**
 * 演示版主题切换与自定义（顶栏入口）：
 *  - 预设：default / cyan / violet；
 *  - 主色、密度、圆角、字体风格、布局可选；
 *  - 立即生效并按项目写入浏览器本地覆盖（serve/hub 只读模式也可用）。
 */
import { useState, type ReactElement } from "react";
import { BgColorsOutlined } from "@ant-design/icons";
import { Button, Divider, Popover, Segmented, Space, Typography } from "antd";

import { useTheme, themeStore, type ThemeSnapshot } from "../../theme/store.ts";
import type { ThemeSpec } from "../../theme/tokens.ts";

const PRIMARY_SWATCHES = ["#1677ff", "#0e7490", "#7c3aed", "#0f766e", "#d97706", "#be123c"];

function withColor(spec: ThemeSpec, primary: string): ThemeSpec {
  return { ...spec, colors: { ...spec.colors, primary } };
}

function ThemePanel({ onClose }: { onClose: () => void }): ReactElement {
  const { spec, tokens }: ThemeSnapshot = useTheme();
  const primary = tokens.colors.primary;
  const update = (next: ThemeSpec): void => themeStore.apply(next);
  return (
    <div style={{ width: 340, display: "flex", flexDirection: "column", gap: 10 }}>
      <Typography.Text strong>主题切换</Typography.Text>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>预设</Typography.Text>
        <div style={{ marginTop: 4 }}>
          <Segmented
            block
            value={spec.preset ?? "default"}
            options={[
              { label: "默认", value: "default" },
              { label: "青色", value: "cyan" },
              { label: "紫色", value: "violet" },
            ]}
            onChange={(value) => {
              const preset = String(value) as NonNullable<ThemeSpec["preset"]>;
              // 切预设时清掉自定义主色，让预设配色完整生效
              const { colors: _colors, ...rest } = spec;
              update({ ...rest, preset });
            }}
          />
        </div>
      </div>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>主色</Typography.Text>
        <Space wrap size={6} style={{ marginTop: 4 }}>
          {PRIMARY_SWATCHES.map((color) => (
            <button
              key={color}
              type="button"
              title={color}
              aria-label={`主色 ${color}`}
              onClick={() => update(withColor(spec, color))}
              style={{
                width: 24,
                height: 24,
                borderRadius: 6,
                border: primary.toLowerCase() === color.toLowerCase() ? "2px solid #111827" : "1px solid #d1d5db",
                background: color,
                cursor: "pointer",
                padding: 0,
                outlineOffset: 2,
              }}
            />
          ))}
          <input
            type="color"
            aria-label="自定义主色"
            value={primary}
            onChange={(event) => update(withColor(spec, event.target.value))}
            style={{ width: 30, height: 26, padding: 0, border: "1px solid #d1d5db", borderRadius: 6, background: "transparent", cursor: "pointer" }}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>{primary}</Typography.Text>
        </Space>
      </div>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>密度</Typography.Text>
        <div style={{ marginTop: 4 }}>
          <Segmented
            block
            value={spec.density ?? "default"}
            options={[
              { label: "默认", value: "default" },
              { label: "紧凑", value: "compact" },
            ]}
            onChange={(value) => update({ ...spec, density: value === "compact" ? "compact" : "default" })}
          />
        </div>
      </div>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>圆角</Typography.Text>
        <div style={{ marginTop: 4 }}>
          <Segmented
            block
            value={spec.radius ?? 6}
            options={[
              { label: "2", value: 2 },
              { label: "6", value: 6 },
              { label: "10", value: 10 },
            ]}
            onChange={(value) => update({ ...spec, radius: Number(value) as ThemeSpec["radius"] })}
          />
        </div>
      </div>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>字体风格</Typography.Text>
        <div style={{ marginTop: 4 }}>
          <Segmented
            block
            value={spec.typography ?? "default"}
            options={[
              { label: "默认", value: "default" },
              { label: "编辑感", value: "editorial" },
            ]}
            onChange={(value) => update({ ...spec, typography: value === "editorial" ? "editorial" : "default" })}
          />
        </div>
      </div>
      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>布局</Typography.Text>
        <div style={{ marginTop: 4 }}>
          <Segmented
            block
            value={spec.layout ?? "antd-pro"}
            options={[
              { label: "经典 antd-pro", value: "antd-pro" },
              { label: "编辑感", value: "editorial" },
            ]}
            onChange={(value) => update({ ...spec, layout: value === "editorial" ? "editorial" : "antd-pro" })}
          />
        </div>
      </div>
      <Divider style={{ margin: "4px 0" }} />
      <Space style={{ justifyContent: "space-between", width: "100%" }}>
        <Button size="small" onClick={() => themeStore.reset()}>恢复默认主题</Button>
        <Button size="small" type="primary" onClick={onClose}>完成</Button>
      </Space>
      <Typography.Text type="secondary" style={{ fontSize: 11, lineHeight: 1.5 }}>
        修改立即生效，并按当前项目保存在本机浏览器覆盖中；不会改写项目只读的 theme.json。
      </Typography.Text>
    </div>
  );
}

export function ThemeSwitcher(): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      trigger="click"
      placement="bottomRight"
      open={open}
      onOpenChange={setOpen}
      content={<ThemePanel onClose={() => setOpen(false)} />}
    >
      <Button size="small" type="text" icon={<BgColorsOutlined />}>
        主题
      </Button>
    </Popover>
  );
}
