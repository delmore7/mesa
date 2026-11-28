/**
 * 数据字典（系统管理骨架）：只做编排。
 *
 * 左侧字典列表、右侧字典项（主从同屏）：改枚举时不必来回跳转，
 * 与「组织树 + 用户表同屏」同一个道理。
 *
 * 一功能一目录：
 *   DictTable        字典列表（左）
 *   DictItemPanel    字典项（右）
 *   DictFormModal    字典新建/编辑
 *   DictItemModal    字典项新建/编辑
 *   useDictSelection 选中与弹窗状态
 *   useDictActions   写操作
 *
 * 数据存在 PGlite 的 `modu_sys_dict` / `modu_sys_dict_item`；
 * 唯一约束 `(dict_code, value)` 由数据库兜底，service 先给出可读报错。
 */
import type { ReactElement } from "react";
import { Col, Row } from "antd";

import { systemStore, useSystem } from "../../../system/store.ts";
import { SYSTEM_WRITE_PERMISSIONS } from "../../../system/types.ts";

import { SystemSectionGate } from "../../../components/system-kit/gate.tsx";
import { canWrite } from "../../../components/system-kit/permissions.ts";
import { DictFormModal } from "./DictFormModal.tsx";
import { DictNotice } from "./DictNotice.tsx";
import { DictItemModal } from "./DictItemModal.tsx";
import { DictItemPanel } from "./DictItemPanel.tsx";
import { DictTable } from "./DictTable.tsx";
import { useDictActions } from "./useDictActions.ts";
import { useDictSelection } from "./useDictSelection.ts";

function DictsBody(): ReactElement {
  const state = useSystem();
  const writable = canWrite(SYSTEM_WRITE_PERMISSIONS.dicts);
  const selection = useDictSelection(state.dicts);
  const actions = useDictActions(
    () => selection.setDictEditing(undefined),
    () => selection.setItemEditing(undefined),
  );

  const editingDict = selection.dictEditing;
  const editingItem = selection.itemEditing;

  return (
    <Row gutter={[16, 16]}>
      <Col xs={24}>
        <DictNotice />
      </Col>

      <Col xs={24} lg={9}>
        <DictTable
          dicts={state.dicts}
          selectedCode={selection.selectedCode}
          canWrite={writable}
          onSelect={selection.select}
          onCreate={() => selection.setDictEditing("new")}
          onRefresh={() => void systemStore.refresh()}
          onEdit={selection.setDictEditing}
          onDelete={(dict) => void actions.removeDict(dict)}
        />
      </Col>

      <Col xs={24} lg={15}>
        <DictItemPanel
          dict={selection.selected}
          canWrite={writable}
          onCreate={() => selection.setItemEditing("new")}
          onEdit={selection.setItemEditing}
          onDelete={(item) => {
            if (selection.selected) void actions.removeItem(selection.selected.code, item);
          }}
        />
      </Col>

      <DictFormModal
        open={editingDict !== undefined}
        dict={editingDict === "new" ? undefined : editingDict}
        onCancel={() => selection.setDictEditing(undefined)}
        onSubmit={(values) =>
          actions.saveDict(values, editingDict && editingDict !== "new" ? editingDict.code : undefined)
        }
      />

      <DictItemModal
        open={editingItem !== undefined}
        dictName={selection.selected?.name ?? ""}
        item={editingItem === "new" ? undefined : editingItem}
        onCancel={() => selection.setItemEditing(undefined)}
        onSubmit={(values) => {
          if (!selection.selected) return Promise.resolve(false);
          return actions.saveItem(
            selection.selected.code,
            values,
            editingItem && editingItem !== "new" ? editingItem.value : undefined,
          );
        }}
      />
    </Row>
  );
}

export function DictsSection(): ReactElement {
  return (
    <SystemSectionGate section="dicts">
      <DictsBody />
    </SystemSectionGate>
  );
}
