<h1 align="center">Rosterloom for Linux</h1>

<p align="center"><img src="assets/rosterloom.png" width="96" height="96" alt="Rosterloom"></p>

<p align="center"><a href="README.md">English</a> | 简体中文 | <a href="README.fa.md">فارسی</a></p>

Rosterloom 是 OpenAI 官方 Linux ChatGPT 桌面应用的独立社区发行版。本仓库仅发布源代码。构建时会验证 OpenAI 签名的稳定版软件包并提取其运行时。默认使用包含 ACP 的 [27 项功能发布配置](linux-features/features.release.json)。

请使用 [v0.1.0-preview.17](https://github.com/ashokallu/rosterloom/tree/v0.1.0-preview.17) 标签的源码构建当前预览版。维护者已在 Ubuntu 24.04 amd64 上从开发源码完成构建 `2026.12.14.074246` 并验证 Debian 软件包。arm64 和其他发行版尚未验证。Gentoo 与 Nix/NixOS 不受支持。

维护者构建使用了 OpenAI 签名的 amd64 软件包 `26.1209.41427`。如果稳定版索引已更新，请参照[归档软件包构建步骤](docs/build-ubuntu-24.04.md#build-preview14-with-the-archived-openai-package)。

## 安装

克隆仓库后，先阅读[构建依赖](docs/build-and-packaging.md#prerequisites)。默认配置需要 Rust 1.99.1。若尚无所需工具链，请先安装 Rustup，再运行依赖脚本。

```bash
git clone --branch v0.1.0-preview.17 --single-branch https://github.com/ashokallu/rosterloom.git
cd rosterloom
bash scripts/install-deps.sh
```

请将占位符替换为维护者公布的已审核发布标签或完整提交。公开的 `main` 可能早于本源代码。若已有经审核的检出目录，可跳过克隆，并[核对提交](docs/build-ubuntu-24.04.md#2-get-the-source)。构建需要 Node.js 22.12 或更新版本；若 PATH 中已有兼容的 `node`、`npm` 和 `npx`，依赖脚本会直接使用它们。脚本通过 APT 的 `--no-remove` 安装软件包，需要移除软件包时会停止。若当前 Node.js 版本较低，请先阅读[处理步骤（英文）](docs/build-ubuntu-24.04.md#3-install-the-prerequisites)。

首次构建请按[Ubuntu 24.04 分步指南（英文）](docs/build-ubuntu-24.04.md)操作。无需安装 ACP 代理或预构建的 Rosterloom 软件包。

在同一个 shell 中按照[发布配置准备步骤](docs/build-and-packaging.md#prepare-the-release-profile)选择固定的 Rust 工具链，构建固定源码版本的 CLI 和 ACP scope gate，并保留步骤中指定的摘要与源码提交变量。然后运行 `make build-app`。

按照[辅助程序记录与打包步骤](docs/build-and-packaging.md#record-helper-inputs-and-package)记录完整的辅助程序来源。在同一 shell 中生成并安装 Debian 软件包。

```bash
make deb PACKAGE_WITH_UPDATER=1
make install
```

`make install` 用 APT 安装本地 Rosterloom 软件包并解析依赖。安装后的启动器为 `rosterloom`，桌面菜单名称为 **Rosterloom**。

- **获取 Rosterloom 的新功能和修复。** 从 [GitHub 发布页](https://github.com/ashokallu/rosterloom/releases) 获取新的发布标签，重新构建并安装生成的 `.deb`。
- **更新 OpenAI ChatGPT 桌面运行时。** 可选更新器使用新版已签名的运行时重新构建当前安装的 Rosterloom 版本。全新安装默认关闭更新服务。如需启用，请运行 `systemctl --user enable --now rosterloom-update-manager.service`。若要省略更新器，打包时使用 `PACKAGE_WITH_UPDATER=0`。[更新器指南（英文）](docs/updater.md)

默认情况下官方 ChatGPT 和 Rosterloom 共用 Codex 配置。启动前请关闭官方 ChatGPT 和其他使用该配置的桌面实例。

## 配置与文档

- [Ubuntu 24.04 分步构建指南（英文）](docs/build-ubuntu-24.04.md)
- [让编码代理安装 ACP 工具并配置项目 Council（英文）](docs/agents/agent-led-acp-setup.md)
- [构建所需磁盘空间与 CPU 占用（英文）](docs/build-ubuntu-24.04.md#build-storage-and-cpu-use)
- [卸载与清理本地数据（英文）](docs/uninstall.md)
- [Rosterloom 新增功能概览（英文）](docs/feature-overview.md) · [原始 PDF](https://drive.google.com/file/d/12Ts6Hza8m-fdKcZRn5_NVoEPlI7ZP6F6/view)
- [架构（英文）](docs/architecture.md)
- [如何构建和打包](docs/build-and-packaging.md)
- [维护工作流程](docs/maintainer-workflows.md)
- [本机设置与功能选择](docs/native-setup.md)
- [ACP 代理安装指南](docs/agents/acp-host-checklist-ubuntu-24.md)
- [项目说明](docs/how-rosterloom-works.md)
- [许可证](LICENSE)

现有 Council 可将设置、角色说明和安装指南迁移到分目录布局。请参阅[项目 Council 目录](.codex-council/README.md#layout)。
