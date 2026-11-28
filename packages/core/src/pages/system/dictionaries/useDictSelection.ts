/**
 * 数据字典页的显隐状态（选中字典 / 两个弹窗）。
 *
 * 抽成 hook 而不是塞进 index.tsx：选中项要跟随数据变化回落
 * （字典被删后不能继续指着它），这段逻辑带副作用，放在编排层会挤爆行数。
 */
import { useEffect, useMemo, useState } from "react";

import type { SystemDict, SystemDictItem } from "../../../system/types.ts";

export function useDictSelection(dicts: SystemDict[]): {
  selectedCode?: string;
  selected?: SystemDict;
  select: (code: string) => void;
  dictEditing: SystemDict | "new" | undefined;
  setDictEditing: (value: SystemDict | "new" | undefined) => void;
  itemEditing: SystemDictItem | "new" | undefined;
  setItemEditing: (value: SystemDictItem | "new" | undefined) => void;
} {
  const [selectedCode, setSelectedCode] = useState<string | undefined>();
  const [dictEditing, setDictEditing] = useState<SystemDict | "new" | undefined>();
  const [itemEditing, setItemEditing] = useState<SystemDictItem | "new" | undefined>();

  // 选中项跟随数据：首次进入选第一个；被删除后回落到第一个
  useEffect(() => {
    if (dicts.length === 0) {
      if (selectedCode !== undefined) setSelectedCode(undefined);
      return;
    }
    if (!selectedCode || !dicts.some((dict) => dict.code === selectedCode)) {
      setSelectedCode(dicts[0]!.code);
    }
  }, [dicts, selectedCode]);

  const selected = useMemo(
    () => dicts.find((dict) => dict.code === selectedCode),
    [dicts, selectedCode],
  );

  return {
    selectedCode,
    selected,
    select: setSelectedCode,
    dictEditing,
    setDictEditing,
    itemEditing,
    setItemEditing,
  };
}
