import { reactive } from "vue";
import { api, type WorkbenchSummary } from "@workflow/client";

interface WorkbenchState {
  summary: WorkbenchSummary | null;
  loading: boolean;
  error: string;
}

export const workbench = reactive<WorkbenchState>({
  summary: null,
  loading: false,
  error: "",
});

let inflight: Promise<void> | null = null;

export function refreshSummary(): Promise<void> {
  if (inflight) return inflight;
  workbench.loading = true;
  inflight = api
    .getSummary()
    .then((summary) => {
      workbench.summary = summary;
      workbench.error = "";
    })
    .catch((error: unknown) => {
      workbench.error = error instanceof Error ? error.message : "无法加载待办统计。";
    })
    .finally(() => {
      workbench.loading = false;
      inflight = null;
    });
  return inflight;
}
