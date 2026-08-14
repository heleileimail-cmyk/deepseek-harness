# DeepSeek Harness desktop app

English | [中文](README.zh.md)

This private workspace package defines the production dependency closure and platform shells for self-contained DeepSeek Harness desktop apps. It is a distribution build input, not an npm release.

## Build

On an arm64 or Intel Mac with Xcode Command Line Tools, run:

```sh
pnpm install
pnpm run package:macos
```

The build compiles the repository, deploys a symlink-free production runtime, downloads and verifies the pinned official Node.js runtime, compiles the Swift WebKit shell, performs an ad-hoc code signature, and writes a DMG plus ZIP under `.artifacts/desktop/`.

Use `pnpm run package:macos -- --skip-build` when the repository artifacts are already current. The command requires network access to download Node.js unless the verified archive is present in `.cache/dsh-desktop/`.

On 64-bit Windows, run:

```powershell
pnpm install
pnpm run package:windows
```

The Windows build deploys the same production closure, bundles the verified official Node.js runtime, packages a sandboxed Electron window, boots the copied backend as a smoke test, and writes `DeepSeek-Harness-Windows-x64.exe` plus its checksum under `.artifacts/desktop/`. The EXE is a portable, self-extracting application; it does not require an installer.

The manually dispatched `Desktop release` GitHub Actions workflow builds arm64 macOS, Intel macOS, and Windows x64 on matching hosted runners. It publishes a GitHub Release only after every copied runtime passes its boot smoke test and platform checksum verification.

## Runtime contents

Every app contains Node.js, pnpm, the built Web frontend, every production package, matching native modules, the project license, and generated third-party notices. macOS uses the system WebKit; Windows carries Electron and its Chromium runtime. macOS app data is stored under `~/Library/Application Support/DeepSeek Harness`, with logs under `~/Library/Logs/DeepSeek Harness/`. Windows uses Electron's per-user application-data and log directories.

The backend binds an operating-system-assigned port on `127.0.0.1`; the native window opens only that local origin and hands activated external links to the default browser.

## Distribution limitation

The generated macOS apps are ad-hoc signed for local verification. Public download without the macOS unidentified-developer warning requires a Developer ID Application certificate and Apple notarization. The Windows executable is also unsigned and can trigger Microsoft Defender SmartScreen until it is signed with a trusted Windows code-signing certificate. These credentials are intentionally not part of the repository.
