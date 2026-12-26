<h1 align="center">
  <img src="../../src-tauri/icons/128x128.png" alt="" width="44" height="44" valign="middle"> Draftway
</h1>

<p align="center">
  <strong>在本地管理项目地图、AI 会话和笔记。</strong><br>
  从地图节点发起会话，把有用的回复存成节点，随时回到原消息查看上下文。
</p>

<p align="center">
  <a href="#快速开始"><strong>快速开始</strong></a> ·
  <a href="#windows-桌面版">Windows</a> ·
  <a href="../../README.md">English</a> ·
  <a href="https://github.com/Tjh-UKN/draftway#start-of-content">★ 点星</a>
</p>

<p align="center">
  <a href="workbench.webp"><img src="workbench.webp" width="1120" alt="Atlas 1.0 项目地图与 Codex 会话并排显示，右侧会话里的发布检查清单已保存到左侧 QA sweep 节点下"></a>
  <br><sub>浏览器预览实拍，展示开发中的新版地图布局。项目和 Codex 会话均为演示数据。</sub>
</p>

## 从地图节点到下一步任务

### 在地图上拆解项目

在侧栏给工作区分组，用地图节点组织想法、任务和文档。拖动节点调整层级，按 **Ctrl+K** 搜索节点标题和正文。[地图操作](../mindmap-editing.md) · [关联材料](../materials.md)

<details>
  <summary>查看 Atlas 1.0 项目地图</summary>
  <p>项目分为计划、测试和发布三个分支。测试分支的 QA sweep 节点下有一份发布检查清单。</p>
  <a href="project-map.webp"><img src="project-map.webp" alt="Atlas 1.0 的三个分支和 QA sweep 节点下的发布检查清单"></a>
</details>

### 从节点发起会话

在 Windows 版中，从节点启动 Codex、Claude Code 或 Pi，分屏查看地图和会话。点 **并行** 让多个会话分工处理同一项任务。在 **Agent 总览** 查看哪些会话在等你回复。[会话与并行任务](../conversation-workbench.md)

<details>
  <summary>查看 QA sweep 节点关联的 Codex 会话</summary>
  <p>模拟会话中，Codex 列出发布前要做的三项检查。点回复下方的「查看地图产物」，即可打开地图上的检查清单。</p>
  <a href="agent-session.webp"><img src="agent-session.webp" alt="Codex 模拟会话中的发布检查清单和查看地图产物按钮"></a>
</details>

### 保存结果，接着做

在回复下方点 **保留到地图** 保存整条回复，或选中文字后点 **保留选段**。打开新节点，点 **回到原消息** 查看上下文，或点 **创建下一步** 添加子任务。你可以跨工作区搜索产物、文档和笔记。[个人知识库](../personal-knowledge.md)

<details>
  <summary>在知识库中查找检查清单</summary>
  <p>搜索 Release，可以找到 Atlas 1.0 的发布检查清单、发布说明和发布范围文档。</p>
  <a href="knowledge-library.webp"><img src="knowledge-library.webp" alt="个人知识库中 Atlas 1.0 工作区的 Release 搜索结果"></a>
</details>

下次打开项目，点侧栏的 **继续工作** 或按 **Ctrl+Shift+J**，就能找到上次停留的位置、待办、草稿和最近的产物。[产品原则与工作流](../draftway-principles.md)

## 快速开始

安装 Git 和 Node.js 20.19.0 或更高版本，克隆仓库并安装依赖。

```powershell
git clone https://github.com/Tjh-UKN/draftway.git
cd draftway
npm ci
```

### 浏览器预览

运行 `npm run dev`，打开 [http://127.0.0.1:1420/next.html](http://127.0.0.1:1420/next.html)。预览使用独立的浏览器存储和模拟会话，无需登录 AI 服务。

1. 点侧栏 **搜索** 旁的 **+**，选择 **新建工作区**，填写名称后点 **创建工作区**。
2. 把鼠标移到中心节点上，点 **+** 添加子节点。输入 `QA sweep`，按 **Enter** 保存。
3. 点节点上的 **查看节点详情**，在 **新建会话** 里选择一个执行器。发送消息后，把鼠标移到回复上，点 **保留到地图**。

### Windows 桌面版

安装 Rust MSVC 工具链、Visual Studio 的 **使用 C++ 的桌面开发** 工作负载和 WebView2。在仓库根目录构建并启动桌面版。

```powershell
npm run desktop:workbench
.\src-tauri\target\release\northstar.exe
```

在本机安装并配置 Codex、Claude Code 或 Pi，然后在 Draftway 的 **接入与设置** 中点 **重新检测**。会话使用本机执行器配置的服务和凭据。

如需单独安装预览版，运行 `npm run desktop:next:release` 生成安装包。预览版有独立的数据目录。[Windows 构建与配置](../windows-delivery.md)

## 跟进 PR 和 Issue

Windows 版支持 GitHub 和 GitCode。配置好本机平台凭据后，可从侧栏跨仓库查看 PR 和 Issue。

- **我的 PR** 汇总你创建的未关闭 PR。查看 CI 结果和文件差异，关联已有会话或新建会话草稿。[PR 跟踪](../pr-monitor.md)
- **Issue 看板** 汇总与你有关的 Issue，也可以指定多个仓库。[Issue 看板与插件](../plugins.md)

Issue 看板的工作区关联功能正在开发中。打开一条 Issue 后，可在指定工作区新建任务、关联节点或创建带有标题和原帖链接的会话草稿。

## 本地数据与备份

桌面版把工作区和会话历史保存在本机 SQLite 数据库中。点页签旁的 **+**，选择 **业务组件 → 数据与设置**，可导出或恢复 ZIP 备份。外部项目目录和 Obsidian 库需要另行备份。[备份与恢复](../backup-recovery.md)

## 更多

- [Agent 工作区工具（MCP）](../workspace-tools.md) · [经典工作台使用手册](../classic-workbench.md)
- [反馈问题或提功能建议](https://github.com/Tjh-UKN/draftway/issues)
