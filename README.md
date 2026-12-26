<h1 align="center">
  <img src="src-tauri/icons/128x128.png" alt="" width="44" height="44" valign="middle"> Draftway
</h1>

<p align="center">
  <strong>A local workbench for project maps, AI sessions, and notes.</strong><br>
  Track PRs and issues across GitHub and GitCode. Start a session from a map node and save the reply with your project.
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a> ·
  <a href="#windows-desktop">Windows</a> ·
  <a href="#github-and-gitcode-on-windows">PRs &amp; Issues</a> ·
  <a href="docs/readme/README.zh-CN.md">简体中文</a> ·
  <a href="https://github.com/Tjh-UKN/draftway#start-of-content">★ Star</a>
</p>

<p align="center">
  <a href="docs/readme/desktop-workbench.webp"><img src="docs/readme/desktop-workbench.webp" width="1120" alt="The Windows sidebar shows My PRs with two items requiring attention and the Issue board. The Atlas 1.0 map and a Codex session appear side by side."></a>
  <br><sub>Windows desktop interface in Simplified Chinese, shown with sample data and a map layout in development.</sub>
</p>

## From a map node to a follow-up task

### Map the project

Group workspaces in the sidebar and drag nodes to organize tasks, ideas, and documents. Press **Ctrl+K** to search node titles and text. [Map controls](docs/mindmap-editing.md) · [Linked materials](docs/materials.md)

<details>
  <summary>See the Atlas 1.0 project map</summary>
  <p>Plan, Test, and Ship each have their own branch. The release checklist sits under QA sweep in the Test branch.</p>
  <a href="docs/readme/project-map.webp"><img src="docs/readme/project-map.webp" alt="The Atlas 1.0 map with a saved checklist under QA sweep"></a>
</details>

### Work with an agent

On Windows, start Codex, Claude Code, or Pi from a node. Keep the map and chat side by side. Choose **并行** (Parallel) to split a task across sessions. Open **Agent 总览** (Agent overview) to see which sessions need your input. [Sessions and parallel tasks](docs/conversation-workbench.md)

<details>
  <summary>See the Codex session linked to QA sweep</summary>
  <p>In this simulated session, Codex lists three checks for the Atlas release. The button below the reply opens the checklist on the map.</p>
  <a href="docs/readme/agent-session.webp"><img src="docs/readme/agent-session.webp" alt="A simulated Codex session with a release checklist and the button to view it on the map"></a>
</details>

### Save the result and continue

Choose **保留到地图** (Save to map) to keep a reply, or select text and choose **保留选段** (Save selection). From the new node, return to the original message or create a follow-up task. Search saved results, documents, and notes across workspaces. [Personal knowledge library](docs/personal-knowledge.md)

<details>
  <summary>See the checklist in the knowledge library</summary>
  <p>A search for “Release” finds the checklist alongside the release notes and scope document.</p>
  <a href="docs/readme/knowledge-library.webp"><img src="docs/readme/knowledge-library.webp" alt="Search results for Release under Atlas 1.0 in the personal knowledge library"></a>
</details>

When you return, open **继续工作** (Resume work) in the sidebar or press **Ctrl+Shift+J** to see where you left off, along with pending tasks, drafts, and recent results. [How Draftway works](docs/draftway-principles.md)

## GitHub and GitCode on Windows

**我的 PR** (My PRs) and **Issue 看板** (Issue board) are built into the desktop app. Configure your local GitHub or GitCode credentials, then open either panel from the sidebar.

### My PRs

View your open pull requests across repositories. Select a PR to see its CI checks, file changes, and merge status. In this example, the Windows restore check failed on PR #128. Open the linked **Release QA** session to continue investigating. [PR monitor](docs/pr-monitor.md)

<a href="docs/readme/my-pr.webp"><img src="docs/readme/my-pr.webp" alt="My PRs shows six open pull requests across GitHub and GitCode. PR 128 has a failed Windows restore check and a linked Release QA session."></a>

### Issue board

Choose **与我有关** (Related to me) to see issues you opened or were assigned. On GitHub, this also includes mentions and comments. Choose **多个仓库** (Multiple repositories) to build a list from selected repositories. [Issue board and plugins](docs/plugins.md)

<a href="docs/readme/issue-board.webp"><img src="docs/readme/issue-board.webp" alt="The Issue board shows six issues from GitHub and GitCode, with labels for assignments, mentions, comments, and issues you opened."></a>

Workspace actions are in development. They let you create a task, link a map node, or prepare a session draft with the issue title and link.

## Quick start

Install Git and Node.js 20.19.0 or later. Clone the repository and install dependencies.

```sh
git clone https://github.com/Tjh-UKN/draftway.git
cd draftway
npm ci
```

### Browser preview

Run `npm run dev` and open [http://127.0.0.1:1420/next.html](http://127.0.0.1:1420/next.html). The preview uses separate browser storage and simulated agents, so you can try the workflow without an agent account.

1. Click **+** next to **搜索** (Search), choose **新建工作区** (New workspace), enter a name, and click **创建工作区** (Create workspace).
2. Hover over the center node and click **+**. Name the child node `QA sweep` and press **Enter**.
3. Click the node’s info button (**查看节点详情**), choose **新建会话** (New session), and select an agent. Send a message, then hover over the reply and click **保留到地图** (Save to map).

### Windows desktop

Install the Rust MSVC toolchain, Visual Studio’s **Desktop development with C++** workload, and WebView2. From the repository root, build and launch the desktop workbench.

```powershell
npm run desktop:workbench
.\src-tauri\target\release\northstar.exe
```

Install and configure Codex, Claude Code, or Pi on your computer. In Draftway, open **接入与设置** (Connections and settings) and click **重新检测** (Detect again). Sessions use the provider and credentials configured in the local agent.

Run `npm run desktop:next:release` to build a preview installer with its own data directory. [Windows build and setup](docs/windows-delivery.md)

## Local data and backups

The desktop app stores workspaces and session history in local SQLite databases. Click **+** beside the pane tabs and choose **业务组件 → 数据与设置** (Business components → Data and settings) to export or restore a ZIP backup. Back up external project folders and Obsidian vaults separately. [Backup and recovery](docs/backup-recovery.md)

## More

- [Workspace tools for agents (MCP)](docs/workspace-tools.md) · [Classic workbench guide](docs/classic-workbench.md)
- [Report a bug or request a feature](https://github.com/Tjh-UKN/draftway/issues)
