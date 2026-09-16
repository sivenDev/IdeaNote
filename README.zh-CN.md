# IdeaNote

Local-first 桌面工作区：用手绘画布做草图和幻灯片，用 Markdown 写文档，并在编辑器旁调用 AI Agent。

[English](./README.md)

<p align="center">
  <img src="docs/assets/screenshot.jpg" alt="IdeaNote 工作台：左侧工作区、中间 IdeaSketch 画布、右侧 AI Agent">
</p>

IdeaNote 启动后进入左、中、右三栏：左侧是工作区文件树，中间始终只打开一个当前文件编辑器，右侧是可折叠的 AI Agent。文档保存在磁盘上的真实文件中，而不是应用私有数据库。

## 功能特性

- **工作区与单文件模式** — 打开任意本地目录作为 Workspace，或直接打开单个 `.is` / `.md` 文件。两种模式共用同一套编辑器与保存流程。
- **IdeaSketch** — 基于 [Excalidraw](https://excalidraw.com/) 的自由画布，支持多页、镜头（Cameras）、内嵌图片与全屏放映。
- **Markdown** — 编辑普通 UTF-8 Markdown，CodeMirror 编辑、GFM 预览、Mermaid 图表，以及经过消毒的 HTML 代码块。
- **AI Agent** — 右侧 Agent 可以阅读并修改当前文件。在工作区模式下还可发现、搜索文件，并在批准后写入。也可以完全关闭 AI。
- **真实文件为真相源** — 工作区元数据放在延迟创建的 `.ideanote/` 中，仅在首次成功创建或保存文件后生成。打开目录本身不会改动该目录。
- **安全的本地持久化** — 原子写入、崩溃恢复、自动保存，不会静默覆盖外部修改。
- **桌面壳层** — 最近文件、Light / Dark / System 主题，以及全局设置中心。

## 快速开始

### 环境要求

- Node.js 18+
- Rust stable 工具链
- Tauri v2 依赖（[安装指南](https://v2.tauri.app/start/prerequisites/)）

### 安装依赖

```bash
npm install
```

### 本地开发

```bash
# 仅前端（打开 http://localhost:1420）
npm run dev

# 完整桌面应用（Tauri + Vite）
npm run tauri dev
```

### 构建

```bash
# 前端生产构建
npm run build

# 桌面应用打包
npm run tauri build
```

### 测试

```bash
# Rust 后端测试
cd src-tauri && cargo test

# 前端契约测试
node --test tests/*.test.mjs
```

## 文件格式

| 类型 | 扩展名 | 说明 |
|------|--------|------|
| IdeaSketch | `.is` | Excalidraw 页面组成的 ZIP 包，便携且自包含。 |
| Markdown | `.md` | 普通 UTF-8 文本，不打包。 |

Workspace 就是你选择的真实目录。用户文件留在该目录中，IdeaNote 不会把它们复制到私有存储。详见 [文档格式](./docs/file-format.md) 与 [工作区格式](./docs/workspace-format.md)。

## 技术栈

| 层级 | 技术 |
|------|------|
| 前端 | React 19、TypeScript、Vite 7、Tailwind CSS v4 |
| 草图画布 | @excalidraw/excalidraw 0.18 |
| Markdown | CodeMirror 6、react-markdown、Mermaid |
| 桌面 | Tauri v2 |
| 后端 | Rust |
| Agent | Codex app-server，并回退到 OpenAI 兼容 Runtime |

## 项目结构

```text
src/                      # React 工作台（工作区、编辑器、Agent UI）
src-tauri/                # Tauri/Rust 宿主（文件、工作区、Agent Runtime）
  src/document_formats/   # IdeaSketch 与 Markdown 读写
  src/agent/              # Agent 核心、Tools 与 Skills
docs/                     # 产品文档与格式说明
```

## 参与贡献

欢迎提交 Issue 和 Pull Request。

## 许可证

[MIT](./LICENSE)
