/**
 * 字典页的写操作（hook）：字典与字典项的增删改。
 *
 * 抽出来的原因：`index.tsx` 要守住 ≤120 行；这里的四个动作都是
 * 「调 store + 提示 + 收尾」的重复模式。
 */
import { useWriteFeedback } from "../../../components/system-kit/feedback.tsx";
import { systemStore } from "../../../system/store.ts";
import type { SystemDict, SystemDictItem } from "../../../system/types.ts";
import type { DictFormValues } from "./DictFormModal.tsx";
import type { DictItemValues } from "./DictItemModal.tsx";

export function useDictActions(closeDict: () => void, closeItem: () => void): {
  saveDict: (values: DictFormValues, originalCode?: string) => Promise<boolean>;
  removeDict: (dict: SystemDict) => Promise<void>;
  saveItem: (dictCode: string, values: DictItemValues, originalValue?: string) => Promise<boolean>;
  removeItem: (dictCode: string, item: SystemDictItem) => Promise<void>;
} {
  const { notifyAsync } = useWriteFeedback();

  const saveDict = async (values: DictFormValues, originalCode?: string): Promise<boolean> => {
    const ok = await notifyAsync(
      systemStore.saveDict(
        {
          code: values.code,
          name: values.name,
          description: values.description,
          status: values.status,
        },
        originalCode,
      ),
      originalCode ? "字典已保存" : "字典已创建",
    );
    if (ok) closeDict();
    return ok;
  };

  const removeDict = async (dict: SystemDict): Promise<void> => {
    await notifyAsync(systemStore.deleteDict(dict.code), `已删除字典 ${dict.name}`);
  };

  const saveItem = async (
    dictCode: string,
    values: DictItemValues,
    originalValue?: string,
  ): Promise<boolean> => {
    const ok = await notifyAsync(
      systemStore.saveDictItem(
        dictCode,
        {
          value: values.value,
          label: values.label,
          color: values.color,
          sort: values.sort,
          status: values.status,
        },
        originalValue,
      ),
      originalValue ? "字典项已保存" : "字典项已新增",
    );
    if (ok) closeItem();
    return ok;
  };

  const removeItem = async (dictCode: string, item: SystemDictItem): Promise<void> => {
    await notifyAsync(systemStore.deleteDictItem(dictCode, item.value), `已删除 ${item.value}`);
  };

  return { saveDict, removeDict, saveItem, removeItem };
}
