/**
 * MESA Pro 组合二进制的程序化入口（base 侧对外面，Apache）。
 *
 * 只有四样东西：命令入口、宿主注入、运行时宿主、license 判定与同步、版本。Pro 的构建把本文件编进企业版二进制，
 * 在同一进程里 `setExtensionHostOverride(...)` 之后 `runCli(...)`；**不导出内部模块**，
 * 保证「pro 不 import base 源码」的纪律在 API 层面也成立。
 */
export { runCli } from "./run.ts";
export { setExtensionHostOverride, type ExtensionHost, type ExtensionHostFactory } from "./extensionHost.ts";
export {
  loadLicense,
  runLicenseSync,
  type LicenseFailure,
  type LicenseFailureCode,
  type LoadedLicense,
} from "./licenseApi.ts";
export { RUNTIME_HOST_API, currentRuntimeHostMode, setRuntimeHostOverride, type RuntimeHost } from "./runtimeHost.ts";
export { cliVersion } from "./version.ts";
export { createCockpitHandler, type CockpitHandlerOptions } from "./cockpitServer.ts";
