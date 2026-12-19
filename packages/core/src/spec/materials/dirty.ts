/**
 * 表单脏状态上下文（v2.12）：Modal/Drawer 提供，内部 DataForm 标记未保存修改，
 * 用于关闭前拦截（dirtyGuard）。独立小文件避免 layout.tsx 与 data.tsx 互相依赖。
 */
import { createContext, useContext } from "react";

export interface FormDirtyHandle {
  markDirty: (dirty: boolean) => void;
}

export const FormDirtyContext = createContext<FormDirtyHandle | null>(null);

export function useFormDirty(): FormDirtyHandle | null {
  return useContext(FormDirtyContext);
}
