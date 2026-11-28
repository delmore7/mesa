# modu-platform-windows-x64

`modu-platform` 的 windows-x64 平台二进制包，安装 `modu-platform` 时由 npm 按 `os`/`cpu` 自动装上。

**不要直接安装本包** —— 命令入口在 [`modu-platform`](https://www.npmjs.com/package/modu-platform)（bin：`modu`）。本包只含两个自包含单文件二进制：

- `modu-windows-x64.exe` —— 服务端子命令：serve / hub / check / admin / backup / restore / env / cockpit / change / release
- `modu-mcp-windows-x64.exe` —— MCP stdio 服务（JSON-RPC，22+ 工具）

## License

Apache-2.0
