# DeepSeek Harness 桌面应用

[English](README.md) | 中文

这个私有 workspace 包定义了自包含 DeepSeek Harness 桌面应用的生产依赖闭包与各平台外壳。它是分发构建输入，不是 npm 发布包。

## 构建

在装有 Xcode Command Line Tools 的 arm64 或 Intel Mac 上运行：

```sh
pnpm install
pnpm run package:macos
```

构建命令会编译仓库、部署不含符号链接的生产运行时、下载并校验固定版本的官方 Node.js、编译 Swift WebKit 外壳、执行 ad-hoc 代码签名，并在 `.artifacts/desktop/` 下生成 DMG 和 ZIP。

仓库构建产物已是最新时，可运行 `pnpm run package:macos -- --skip-build`。除非 `.cache/dsh-desktop/` 中已有校验通过的归档文件，否则该命令需要联网下载 Node.js。

在 64 位 Windows 上运行：

```powershell
pnpm install
pnpm run package:windows
```

Windows 构建会部署相同的生产依赖闭包，内置校验过的官方 Node.js 运行时，封装启用沙箱的 Electron 窗口，启动复制后的后端进行冒烟测试，并在 `.artifacts/desktop/` 下生成 `DeepSeek-Harness-Windows-x64.exe` 及其校验文件。该 EXE 是便携式自解压应用，不需要安装程序。

手动触发的 `Desktop release` GitHub Actions 工作流会在匹配的托管 runner 上分别构建 arm64 macOS、Intel macOS 和 Windows x64。只有全部复制后的运行时通过启动冒烟测试和平台校验值检查后，工作流才发布 GitHub Release。

## 运行时内容

每个平台的应用都包含 Node.js、pnpm、构建后的 Web 前端、全部生产包、匹配的原生模块、项目许可证和生成的第三方声明。macOS 使用系统 WebKit；Windows 携带 Electron 及其 Chromium 运行时。macOS 应用数据存储在 `~/Library/Application Support/DeepSeek Harness`，日志位于 `~/Library/Logs/DeepSeek Harness/`；Windows 使用 Electron 的当前用户应用数据与日志目录。

后端在 `127.0.0.1` 上使用操作系统分配的端口；原生窗口只打开该本地来源，并将用户点击的外部链接交给默认浏览器。

## 分发限制

生成的 macOS 应用使用 ad-hoc 签名进行本地验证。若要公开下载且不出现 macOS“无法验证开发者”提示，还需要 Developer ID Application 证书与 Apple 公证。Windows 可执行文件同样未签名，在使用可信 Windows 代码签名证书之前可能触发 Microsoft Defender SmartScreen。这些凭据不会存放在仓库中。
