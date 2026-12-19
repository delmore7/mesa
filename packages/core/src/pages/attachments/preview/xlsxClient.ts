import type { XlsxPreviewResult, XlsxWorkerResponse } from "./xlsxTypes.ts";

/** read-excel-file 自带读取 worker；我们再放进独立 Worker，主线程只接收有上限的字符串表格 */
export function parseXlsxInWorker(buffer: ArrayBuffer): Promise<XlsxPreviewResult> {
  return new Promise((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./xlsx.worker.ts", import.meta.url), { type: "module" });
    } catch (error) {
      reject(error instanceof Error ? error : new Error("无法创建表格解析线程"));
      return;
    }
    let settled = false;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      worker.terminate();
      action();
    };
    worker.onmessage = (event: MessageEvent<XlsxWorkerResponse>) => {
      finish(() => {
        if (event.data.ok) resolve(event.data.result);
        else reject(new Error(event.data.error));
      });
    };
    worker.onerror = () => finish(() => reject(new Error("表格解析线程异常")));
    worker.postMessage({ buffer }, [buffer]);
  });
}
