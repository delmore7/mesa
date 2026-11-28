/**
 * 用户页的写操作（hook）：新增/编辑、启停、删除。
 *
 * 抽出来的原因：`index.tsx` 要守住 ≤120 行（一页一目录约定），
 * 而这三个动作都是「调 store + 提示 + 收尾」的重复模式，最适合集中在一处。
 */
import { useWriteFeedback } from "../../../components/system-kit/feedback.tsx";
import { systemStore } from "../../../system/store.ts";
import type { SystemResult, SystemUser } from "../../../system/types.ts";
import type { UserFormValues } from "./UserFormModal.tsx";

export function useUserActions(close: () => void): {
  submit: (values: UserFormValues, id?: string) => Promise<boolean>;
  toggleStatus: (user: SystemUser) => Promise<void>;
  remove: (user: SystemUser) => Promise<void>;
  notifyAsync: <T>(run: Promise<SystemResult<T>>, text: string) => Promise<boolean>;
} {
  const { notifyAsync } = useWriteFeedback();

  const submit = async (values: UserFormValues, id?: string): Promise<boolean> => {
    const ok = await notifyAsync(
      systemStore.saveUser(
        {
          username: values.username,
          nickname: values.nickname,
          email: values.email,
          mobile: values.mobile,
          orgCode: values.orgCode,
          remark: values.remark,
          status: values.status,
          roleCodes: values.roleCodes,
          password: values.password,
        },
        id,
      ),
      id ? "用户已保存" : "用户已创建",
    );
    if (ok) close();
    return ok;
  };

  const toggleStatus = async (user: SystemUser): Promise<void> => {
    await notifyAsync(
      systemStore.saveUser(
        {
          username: user.username,
          nickname: user.nickname,
          email: user.email,
          mobile: user.mobile,
          orgCode: user.orgCode,
          remark: user.remark,
          status: user.status === "active" ? "disabled" : "active",
          roleCodes: user.roleCodes,
        },
        user.id,
      ),
      user.status === "active" ? "已停用" : "已启用",
    );
  };

  const remove = async (user: SystemUser): Promise<void> => {
    await notifyAsync(systemStore.deleteUser(user.id), `已删除 ${user.username}`);
  };

  return { submit, toggleStatus, remove, notifyAsync };
}
