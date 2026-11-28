/**
 * SpecPlayground：可玩的核心 —— 左边编辑 spec（JSON），右边实时渲染，下方看动作日志。
 *
 * 它同时是：
 *   · 手册的交互演示器（改一行就看效果）
 *   · 页面的编辑器（保存写回本地数据库）
 *   · 排错工具（校验错误 + 运行时动作日志）
 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { Alert, App as AntApp, Button, Card, Col, Input, Row, Space, Tag, Tooltip, Typography } from "antd";
import { CopyOutlined, ReloadOutlined, SaveOutlined, ThunderboltOutlined } from "@ant-design/icons";

import { catalogPrompt, validateSpec } from "../spec/catalog.ts";
import { SpecErrors, SpecRenderer } from "../spec/renderer.tsx";
import type { SpecRuntime } from "../spec/runtime.ts";
import { isPageSpecV2, type PageSpecV2 } from "../spec/types.ts";
import "../spec/materials/index.ts";

export interface SpecPlaygroundProps {
  /** 初始 spec */
  initialSpec: PageSpecV2;
  /** 保存回调（不传则不显示保存按钮） */
  onSave?: (spec: PageSpecV2) => void;
  /** 编辑器高度 */
  editorHeight?: number;
  /** 是否默认展开"给 AI 的提示词" */
  showPrompt?: boolean;
}

export function SpecPlayground({
  initialSpec,
  onSave,
  editorHeight = 420,
  showPrompt = false,
}: SpecPlaygroundProps): ReactElement {
  const { message } = AntApp.useApp();
  const [draft, setDraft] = useState(() => JSON.stringify(initialSpec, null, 2));
  const [runtime, setRuntime] = useState<SpecRuntime | undefined>();
  const [logTick, setLogTick] = useState(0);
  const [promptOpen, setPromptOpen] = useState(showPrompt);

  useEffect(() => {
    setDraft(JSON.stringify(initialSpec, null, 2));
  }, [initialSpec]);

  // 动作日志随运行时刷新（用于"看得见数据流"）
  useEffect(() => {
    if (!runtime) return;
    const timer = window.setInterval(() => setLogTick((tick) => tick + 1), 800);
    return () => window.clearInterval(timer);
  }, [runtime]);

  const parsed = useMemo(() => {
    try {
      return { spec: JSON.parse(draft) as unknown, error: undefined as string | undefined };
    } catch (error) {
      return { spec: undefined, error: error instanceof Error ? error.message : String(error) };
    }
  }, [draft]);

  const spec = parsed.spec;
  const valid = isPageSpecV2(spec);
  const validation = useMemo(
    () => (valid ? validateSpec(spec as PageSpecV2) : { errors: ["不是合法的 PageSpec v2（需要 version/id/root/elements）"], warnings: [] }),
    [spec, valid],
  );

  const save = useCallback(() => {
    if (!valid) {
      void message.error("spec 结构不合法，无法保存");
      return;
    }
    if (validation.errors.length > 0) {
      void message.error(`还有 ${validation.errors.length} 处错误，先修好再保存`);
      return;
    }
    onSave?.(spec as PageSpecV2);
    void message.success("已写入本地数据库");
  }, [valid, validation.errors.length, spec, onSave, message]);

  const log = runtime?.getLog() ?? [];
  void logTick;

  return (
    <Row gutter={16}>
      <Col xs={24} xl={11}>
        <Card
          size="small"
          title={
            <Space>
              <ThunderboltOutlined />
              spec 编辑器
              {valid ? <Tag color="blue">PageSpec v2</Tag> : <Tag color="red">JSON 不合法</Tag>}
            </Space>
          }
          extra={
            <Space size={4}>
              <Tooltip title="格式化">
                <Button
                  size="small"
                  onClick={() => {
                    if (valid) setDraft(JSON.stringify(spec, null, 2));
                  }}
                >
                  格式化
                </Button>
              </Tooltip>
              <Tooltip title="恢复初始内容">
                <Button size="small" icon={<ReloadOutlined />} onClick={() => setDraft(JSON.stringify(initialSpec, null, 2))} />
              </Tooltip>
              <Tooltip title="复制给 AI 的物料目录提示词">
                <Button
                  size="small"
                  icon={<CopyOutlined />}
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(catalogPrompt())
                      .then(() => message.success("已复制 catalog 提示词"))
                      .catch(() => message.warning("当前环境不支持剪贴板"));
                  }}
                />
              </Tooltip>
              {onSave ? (
                <Button size="small" type="primary" icon={<SaveOutlined />} onClick={save}>
                  保存
                </Button>
              ) : null}
            </Space>
          }
        >
          <Input.TextArea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            spellCheck={false}
            style={{ fontFamily: "Menlo, Consolas, monospace", fontSize: 12 }}
            autoSize={{ minRows: 12, maxRows: Math.round(editorHeight / 18) }}
          />
          {parsed.error ? (
            <Alert style={{ marginTop: 8 }} type="error" showIcon message="JSON 解析失败" description={parsed.error} />
          ) : (
            <div style={{ marginTop: 8 }}>
              <SpecErrors errors={validation.errors} warnings={validation.warnings} />
              {validation.errors.length === 0 && validation.warnings.length === 0 ? (
                <Alert type="success" showIcon message="校验通过：物料、属性、插槽、动作都合法" />
              ) : null}
            </div>
          )}
        </Card>

        <Card
          size="small"
          style={{ marginTop: 12 }}
          title={`动作日志（${log.length}）`}
          extra={
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              取数 / 状态 / 联动都会出现在这里
            </Typography.Text>
          }
        >
          <pre style={{ maxHeight: 180, overflow: "auto", margin: 0, fontSize: 12 }}>
            {log.length > 0 ? log.join("\n") : "（还没有动作）"}
          </pre>
        </Card>
      </Col>

      <Col xs={24} xl={13}>
        <Card
          size="small"
          title="实时渲染"
          extra={
            <Space size={4}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {valid ? `${Object.keys((spec as PageSpecV2).elements ?? {}).length} 个元素` : "—"}
              </Typography.Text>
            </Space>
          }
        >
          {valid && validation.errors.length === 0 ? (
            <SpecRenderer key={(spec as PageSpecV2).id} spec={spec as PageSpecV2} onRuntime={setRuntime} />
          ) : (
            <Alert
              type="warning"
              showIcon
              message="先修正 spec，下面才会渲染"
              description={
                <Typography.Text type="secondary">
                  {validation.errors.length > 0
                    ? `当前有 ${validation.errors.length} 处错误。改完即可实时看到效果。`
                    : "JSON 不合法。"}
                </Typography.Text>
              }
            />
          )}
        </Card>

        {promptOpen ? (
          <Card
            size="small"
            style={{ marginTop: 12 }}
            title="给 AI 的物料目录（catalog.prompt()）"
            extra={
              <Button
                size="small"
                icon={<CopyOutlined />}
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(catalogPrompt())
                    .then(() => message.success("已复制"))
                    .catch(() => message.warning("当前环境不支持剪贴板"));
                }}
              >
                复制
              </Button>
            }
          >
            <pre style={{ maxHeight: 260, overflow: "auto", margin: 0, fontSize: 12 }}>{catalogPrompt()}</pre>
          </Card>
        ) : (
          <Button size="small" style={{ marginTop: 8 }} onClick={() => setPromptOpen(true)}>
            查看给 AI 的物料目录
          </Button>
        )}
      </Col>
    </Row>
  );
}
