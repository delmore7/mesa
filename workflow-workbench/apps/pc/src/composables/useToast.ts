import { reactive } from "vue";

export type ToastTone = "success" | "error" | "info";

export interface Toast {
  id: number;
  title: string;
  message?: string;
  tone: ToastTone;
}

export const toasts = reactive<Toast[]>([]);
let nextId = 1;

export function pushToast(toast: Omit<Toast, "id">, duration = 3200): void {
  const id = nextId++;
  toasts.push({ ...toast, id });
  window.setTimeout(() => dismissToast(id), duration);
}

export function dismissToast(id: number): void {
  const index = toasts.findIndex((toast) => toast.id === id);
  if (index !== -1) toasts.splice(index, 1);
}
