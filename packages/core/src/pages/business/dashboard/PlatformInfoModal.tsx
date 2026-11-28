/**
 * 平台与连接状态（首页弹窗，2026-11-17）。
 *
 * 为什么收进弹窗：这些是**平台实施期**的技术说明（只读横幅 / 连接信息 / schema 概览），
 * 业务用户每天看首页不需要它们常驻；此前它们直接铺在首页，登录后也不消失，
 * 容易被当成「登录提示没处理掉」。首页默认只留标题 + 统计卡，点按钮再看细节。
 */
import type { ReactElement } from "react";
import { Modal, Space } from "antd";

import { CatalogStatusAlerts } from "./CatalogStatusAlerts.tsx";
import { ConnectionCard } from "./ConnectionCard.tsx";
import { ReadOnlyBanner } from "./ReadOnlyBanner.tsx";
import { SchemaOverview } from "./SchemaOverview.tsx";

export function PlatformInfoModal({ open, onClose }: { open: boolean; onClose: () => void }): ReactElement {
  return (
    <Modal open={open} onCancel={onClose} footer={null} width={760} title="平台与连接状态">
      <Space direction="vertical" size={16} style={{ width: "100%" }}>
        <ReadOnlyBanner />
        <CatalogStatusAlerts />
        <ConnectionCard />
        <SchemaOverview />
      </Space>
    </Modal>
  );
}
