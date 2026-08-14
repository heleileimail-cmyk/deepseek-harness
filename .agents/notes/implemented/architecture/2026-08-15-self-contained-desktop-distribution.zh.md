# Agent Note：自包含桌面分发

Status: implemented

[English](2026-08-15-self-contained-desktop-distribution.md) | 中文

> 分工：本文负责 macOS 与 Windows 应用载体、它们的分发闭包和托管发布构建。[GUI 分层与 RPC 协议说明](2026-07-19-gui-layering-and-rpc-protocol.md)继续负责客户端/宿主分层和与信道无关的协议；[单文件可执行 SDK 运行时说明](2026-07-10-single-file-executable-sdk-runtime-distribution.md)继续负责 Python SDK 载体。

## 问题

浏览器应用需要 Node.js 进程、完整生产 workspace 图、构建后的前端资源、原生 addon 和浏览器。让每位接收者安装仓库工具链并运行 `dsh web` 不算桌面分发，因为环境配置、包管理器状态和进程生命周期都暴露给了用户。

桌面产品面向 arm64 macOS 13 或更高版本、Intel macOS 13 或更高版本和 64 位 Windows。每个产物都必须在没有单独安装 Node.js 或 pnpm 时启动，只在本机开放服务，自主管理后端生命周期，并在打包阶段而不是交付后发现 workspace 包或平台原生模块缺失。

## 决策

`native/desktop-app` 是私有部署根 workspace。macOS 载体是原生 AppKit/WebKit 外壳；Windows 载体是使用 portable 目标分发、启用沙箱的 Electron 窗口。二者都会使用单独内置的 Node.js 运行内置 `@deepseek-ai/dsh` CLI 的 `web --port 0`，等待回环地址就绪后仅加载该本地来源。用户点击的外部链接交由默认浏览器打开；关闭应用会终止子服务。

后端只在 `127.0.0.1` 上绑定操作系统分配的端口。macOS 持久数据位于 `~/Library/Application Support/DeepSeek Harness`；Windows 使用 Electron 的当前用户应用数据目录。各平台外壳会把进程输出写到当前用户的平台日志目录。用户凭据和模型设置始终是运行时数据，不进入分发包。

部署清单直接列出完整的可达 workspace 图和 pnpm。`scripts/verify-runtime-closure.ts --require-direct-workspace-dependencies` 遍历普通依赖、可选依赖和必需 peer 边，并拒绝任何未在部署根直接声明的 workspace 包。严格模式仅用于桌面打包，因为不含符号链接的 hoisted 部署需要把每个 workspace 包放在根部；Python SDK 闭包保持原有的必需 peer 检查。

`scripts/desktop-runtime.ts` 负责共享的严格闭包、不含符号链接的部署、源码 workspace 状态保护和复制后运行时启动测试；各平台脚本再添加自己的载体：

- 校验严格的 194 包 workspace 闭包并构建仓库；
- 创建仅含生产依赖的 legacy pnpm 部署并保留源码 workspace 的安装元数据，恢复 legacy hoist、实体化包链接、拒绝残留符号链接，并恢复原生 helper 的可执行权限；
- 下载匹配平台的官方 Node.js 22.22.3 归档，对照发布版 SHA-256 清单校验，将 Node 可执行文件与许可证、项目许可证和生成的第三方声明一并内置；
- 在 macOS 上为宿主架构编译 Swift 外壳，启动复制后的运行时，对应用执行 ad-hoc 签名和完整性验证，再生成标有架构的 DMG、ZIP 和校验文件；
- 在 Windows 上先启动复制后的 Node 运行时，再使用固定的 electron-builder 26.15.3 与 Electron 43.4.0 生成便携式 x64 EXE 和校验文件。

应用使用已交付的 Web HTTP/WebSocket 载体。Windows 使用 Electron 并不实现或删除协议说明中为未来预留的 Electron IPC 载体；它仍是已有浏览器应用外的分发层。

`.github/workflows/desktop-release.yml` 由人工触发，分别在 `macos-15` 上构建 arm64 macOS、在 `macos-15-intel` 上构建 Intel macOS，并在 `windows-latest` 上构建 Windows x64。发布 job 会等待所有平台 job，检查每个平台的校验文件，生成合并校验文件，再创建或更新 GitHub Release。

公开下载若要不出现身份警告，需要仓库之外的身份：macOS 需要 Developer ID Application 和 Apple 公证，EXE 需要可信 Windows 代码签名证书。本地 macOS 构建保留 ad-hoc 签名，以便测试代码完整性；未签名发布产物不声称发布者身份。

## 考虑过的替代方案

**所有平台统一使用 Electron。** Electron 提供熟悉的跨平台外壳，但会重复 macOS 已提供的浏览器引擎，并显著放大两个 Mac 产物。原生 Mac 外壳能保持载体更小。Windows 使用 Electron，是为了提供一致的浏览器运行时，而不依赖单独安装的 WebView2 环境。

**使用 Electron 内置 Node.js 运行后端。** 为普通 Node.js 安装的原生依赖并不共享 Electron 的原生模块 ABI。单独内置官方 Node.js 可执行文件可让已安装的生产依赖闭包与运行时 ABI 保持一致。

**在用户默认浏览器中打开 Web UI。** 这可以内置后端，但无法提供应用自有窗口或可靠的共同生命周期。浏览器标签页可能比服务活得更久或与服务失联，整体体验仍像本地开发服务器而不是已安装应用。

**复用 Python SDK 单文件可执行路线。** 该产物负责 pkg VFS 内的窄 stdio JSON-RPC SDK 对端。桌面产品需要完整 Web 前端、HTTP/WebSocket 载体、动态包资源和原生外壳。相比把 SDK 可执行文件扩展到其契约之外，透明的目录运行时更容易检查、签名和诊断。

**依赖系统安装的 Node.js。** 这样能缩小产物，却重新引入版本漂移和环境配置失败。固定的官方运行时属于产品边界。

## 后果

接收者可以安装 Mac DMG、解压 Mac ZIP 或运行便携式 Windows EXE，在没有 Node.js、pnpm 和仓库 checkout 的情况下使用 DeepSeek Harness。每个平台都继承现有 Web 功能面，并把可变数据存放在分发包外。打包流程会在分发前运行复制后的准确后端运行时，因此 workspace hoist 和原生模块错误会在构建阶段暴露。

平台原生依赖要求在匹配宿主上构建，因此托管工作流属于发布边界，而不只是便利包装。便携式 Windows EXE 会在启动时自解压，并因携带 Chromium 而更大。在维护者配置外部签名凭据之前，公开下载可能显示 Gatekeeper 或 SmartScreen 警告；仓库本身无法也不应制造这些信任身份。
