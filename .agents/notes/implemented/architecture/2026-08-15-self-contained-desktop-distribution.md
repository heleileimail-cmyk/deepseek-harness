# Agent Note: Self-contained desktop distribution

Status: implemented

English | [中文](2026-08-15-self-contained-desktop-distribution.zh.md)

> Division of labor: this note owns the macOS and Windows application carriers, their distribution closure, and the hosted release build. The [GUI layering and RPC protocol note](2026-07-19-gui-layering-and-rpc-protocol.md) continues to own client/host layering and the channel-independent protocol; the [single-file executable SDK runtime note](2026-07-10-single-file-executable-sdk-runtime-distribution.md) continues to own the Python SDK carrier.

## Problem

The browser application requires a Node.js process, the complete production workspace graph, built frontend assets, native addons, and a browser. Asking every recipient to install the repository toolchain and run `dsh web` is not a desktop distribution: it exposes environment setup, package-manager state, and process lifecycle to the user.

The desktop products target arm64 macOS 13 or newer, Intel macOS 13 or newer, and 64-bit Windows. Every artifact must start without a separately installed Node.js or pnpm, keep the service private to the local machine, own its backend lifecycle, and fail during packaging rather than after delivery when a workspace package or platform-native module is missing.

## Decision

`native/desktop-app` is a private deploy-root workspace. The macOS carrier is a native AppKit/WebKit shell. The Windows carrier is a sandboxed Electron window distributed with the portable target. Both start a separately bundled Node.js binary with the bundled `@deepseek-ai/dsh` CLI as `web --port 0`, wait for the loopback readiness URL, and load only that local origin. Activated external links leave through the default browser, and closing the app terminates the child service.

The backend binds only `127.0.0.1` on an operating-system-assigned port. macOS persistent state lives in `~/Library/Application Support/DeepSeek Harness`; Windows uses Electron's current-user application-data directory. Each shell writes process output below the current user's platform log directory. User credentials and model settings remain runtime data and never enter a package.

The deploy manifest directly lists the complete reachable workspace graph plus pnpm. `scripts/verify-runtime-closure.ts --require-direct-workspace-dependencies` traverses ordinary, optional, and required peer edges and rejects any workspace package that is not declared at the deploy root. The strict mode is desktop-specific because its symlink-free hoisted deployment needs every workspace package at the root; the Python SDK closure keeps the existing required-peer check.

`scripts/desktop-runtime.ts` owns the shared strict closure, symlink-free deployment, source-workspace state preservation, and copied-runtime boot test. Platform scripts add their carriers:

- verify the strict 194-package workspace closure and build the repository;
- create a production-only legacy pnpm deploy while preserving the source workspace's install metadata, restore legacy hoists, materialize package links, reject remaining symbolic links, and restore executable native helpers;
- download the matching official Node.js 22.22.3 archive, verify it against the release SHA-256 list, and bundle the Node executable and license together with the project license and generated third-party notices;
- on macOS, compile the Swift shell for the host architecture, boot the copied runtime, ad-hoc sign and verify the app, then produce architecture-labelled DMG, ZIP, and checksum files;
- on Windows, boot the copied Node runtime before Electron packaging, then use pinned electron-builder 26.15.3 and Electron 43.4.0 to produce a portable x64 EXE and checksum file.

The apps use the shipped Web HTTP/WebSocket carrier. The Windows use of Electron does not implement or remove the protocol note's reserved future Electron IPC carrier; it remains a distribution layer around the already implemented browser application.

`.github/workflows/desktop-release.yml` is manually dispatched. It builds arm64 macOS on `macos-15`, Intel macOS on `macos-15-intel`, and Windows x64 on `windows-latest`. The release job waits for all platform jobs, checks every platform checksum, generates a combined checksum file, and creates or updates a GitHub Release.

Public no-warning releases require identities outside the repository: Developer ID Application plus Apple notarization for macOS, and a trusted Windows code-signing certificate for the EXE. Local macOS builds remain ad-hoc signed so code integrity is testable. Unsigned release artifacts do not claim a publisher identity.

## Alternatives considered

**Use Electron on every platform.** Electron provides a familiar cross-platform shell, but it duplicates a browser engine already supplied by macOS and materially enlarges both Mac artifacts. The native Mac shell keeps those carriers smaller. Windows uses Electron because it supplies a consistent browser runtime without depending on a separately installed WebView2 environment.

**Run the backend with Electron's embedded Node.js.** Native dependencies installed for ordinary Node.js do not share Electron's native-module ABI. A separately bundled official Node.js executable keeps the installed production closure and runtime ABI aligned.

**Open the Web UI in the user's default browser.** This bundles the backend but does not create an application-owned window or a reliable shared lifecycle. Browser tabs can outlive or lose the service, and the result still presents as a local development server rather than an installed app.

**Reuse the Python SDK single-file executable route.** That artifact owns a narrow stdio JSON-RPC SDK peer inside pkg's VFS. The desktop product needs the full Web frontend, HTTP/WebSocket carrier, dynamic package resources, and native shell. A transparent directory runtime is easier to inspect, sign, and diagnose than extending the SDK executable beyond its contract.

**Depend on a system Node.js installation.** This reduces artifact size but reintroduces version drift and setup failures. The official pinned runtime is part of the product boundary.

## Consequences

Recipients can install a Mac DMG, unpack a Mac ZIP, or run the portable Windows EXE without Node.js, pnpm, or a repository checkout. Every app inherits the existing Web feature surface and stores mutable data outside the package. Packaging exercises the exact copied backend runtime before distribution, so workspace-hoisting and native-module errors are caught at build time.

Platform-native dependencies require builds on matching hosts, so the hosted workflow is part of the release boundary rather than a convenience wrapper. The portable Windows EXE self-extracts at launch and is larger because it carries Chromium. Public downloads can show Gatekeeper or SmartScreen warnings until maintainers configure external signing credentials; the repository intentionally cannot manufacture those trust identities.
