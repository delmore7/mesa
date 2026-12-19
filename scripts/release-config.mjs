/**
 * 基础版发布命名唯一事实源（0.8.0 起对外统一 mesa 口径）。
 *
 *   npm 包：mesa-platform + mesa-platform-<os>-<arch>
 *   命令：mesa（唯一命令；mesa-platform 不再提供 modu 别名）
 *   平台二进制：mesa-<darwin-arm64|linux-x64|windows-x64>[.exe]
 *
 * build-npm / verify-npm / release-manifest / modu-server/build.binary 共用本清单；
 * 改包名、文件名或平台列表只改这里，避免四处手写漂移。
 * 注意：npm wrapper（npm/cli/bin/mesa.js）随包分发，不能 import 仓库脚本，
 * 它按包内 optionalDependencies 定位同名二进制；verify:npm 会校验两侧一致。
 */
export const RELEASE = {
  product: "MESA",
  packageName: "mesa-platform",
  cliName: "mesa",
  platforms: [
    {
      id: "darwin",
      triple: "bun-darwin-arm64",
      dir: "darwin-arm64",
      pkg: "mesa-platform-darwin-arm64",
      outfile: "mesa-darwin-arm64",
      files: ["mesa-darwin-arm64"],
      platform: "darwin",
      arch: "arm64",
      magic: [0xcf, 0xfa, 0xed, 0xfe],
      label: "Mach-O arm64",
    },
    {
      id: "linux",
      triple: "bun-linux-x64",
      dir: "linux-x64",
      pkg: "mesa-platform-linux-x64",
      outfile: "mesa-linux-x64",
      files: ["mesa-linux-x64"],
      platform: "linux",
      arch: "x64",
      magic: [0x7f, 0x45, 0x4c, 0x46],
      label: "ELF x64",
    },
    {
      id: "windows",
      triple: "bun-windows-x64",
      dir: "windows-x64",
      pkg: "mesa-platform-windows-x64",
      outfile: "mesa-windows-x64.exe",
      files: ["mesa-windows-x64.exe"],
      platform: "win32",
      arch: "x64",
      magic: [0x4d, 0x5a],
      label: "PE x64",
    },
  ],
};
