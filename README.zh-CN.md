# asof-mcp

[English](README.md) | **简体中文**

**给 AI agent 的本地记忆：只追加的日志记「发生过什么」，按领域维护的快照记「现在什么是真的」。**

`asof-mcp` 是一个本地运行、零数据库的 [Model Context Protocol（MCP）](https://modelcontextprotocol.io/) 记忆服务器。它把两层内容都存在你掌控的目录里，都是纯 Markdown：

- `notes/` —— 只追加的日志：决定、事故、实验、更正。
- `state/` —— 每个领域一份简短快照，描述截至核对日期什么是真的。

另外可以放一份 `core.md`，存跨领域的硬规则。

**worker** 会话（干活的那个）读快照、追加笔记。另一个 **curator** 会话（专门整理的）读新笔记，把它们折进快照。没有任何东西会自动去调模型：两个会话都由你的 MCP 宿主运行，服务器只负责强制「谁可以写什么」。

> **版本 0.2.0。** 源码在 GitHub，用 `npx github:tivver/asof-mcp` 直接运行。刻意不发布到 npm registry；`main` 就是发行版。

## 为什么这样设计

长期运行的 agent 记忆很快就会遇到两种失效：

1. **过时事实和当前事实打架。** 旧决定和推翻它的新决定一起被检索出来，agent 不知道该信哪个。
2. **自己维护的摘要膨胀成施工流水账。** 当干活和写总结的是同一个会话时，每一步调试弯路都觉得「以后可能用得上」——10 KB 的现状摘要能膨胀成 60 KB 的逐步回放。

`asof-mcp` 用结构来治这两件事，而不是靠模型自觉守纪律：现状只放在由专门 curator 重写的快照里，原始历史留在 worker 追加的笔记里。随包的示例记忆是一段真实长期助手记忆的脱敏切片。

## 它是怎么工作的

```
worker 追加 ──► notes/（发生过什么，只追加）
                  │
                  └── curator 读新笔记，改写受影响的快照
                                  │
                                  ▼
                       state/（现在什么是真的）
                                  │
                                  ▼
                 下一个 worker 先读快照，再干活
```

1. worker 发现 session store 需要 WAL 模式，调 `memory_append` 追加一条笔记。它改不了 `state/`。
2. 之后，另一个 curator 会话读新笔记，和已有快照核对，再对这些领域调 `state_write`。
3. 下一个 worker 在会话开始时先读快照索引，从当前真相接着干。旧笔记仍留在日志里，带着它的日期——那是历史，不是现状。

角色由工具可用性强制：

- `--mode worker`（默认）：`memory_search`、`memory_read`、`memory_list`、`memory_append`、`core_read`。
- `--mode curator`：再加上 `state_write` 和 `memory_delete`。
- `--mode full`：再加上 `core_write`。

工具列表在服务器启动时就按模式过滤；worker 即使绕过列表、按名字调 curator 专用工具，也会收到 `TOOL_NOT_AVAILABLE`。模式是 MCP 工具面的边界，不是操作系统权限——能直接改文件、或自己用 `--mode full` 启动服务器的人都在边界之外。如果不信任的本地进程共享这个记忆根目录，请用操作系统的文件权限。

## 快速开始

需要 **Node.js 20+** 和 **Git**。`npx` 第一次运行时会拉取本仓库并构建（`prepare` → `tsc`）；之后走缓存。不会在后台常驻任何东西。

> **运行前提示：** `npx github:` 会从 GitHub 下载代码，以你的用户身份执行依赖安装和构建脚本，然后在 `--root` 指定的目录上启动一个本地 stdio 服务器。需要可复现代码时请固定到某个 commit 或 tag。服务器运行时不会发网络请求，也不给这个进程加沙箱。

### 1. 创建记忆根目录

```bash
npx -y github:tivver/asof-mcp init ./my-memory
```

`init` 会创建目录，并填入随包的 **field-notes 演示记忆**（一份入门 `core.md`、2 份快照、12 条短笔记），然后打印可以直接粘贴的客户端配置。加 `--empty` 可创建空白记忆。目录非空时它会拒绝；加 `--force` 才允许只补缺失的起手文件，已有文件绝不覆盖。不指定目录时默认使用 `./asof-memory`。

### 2. 接入一个 worker

把打印出来的配置粘贴进你的 MCP 客户端，重启或重载。它大致长这样——把绝对路径换成 `init` 打印的值（Windows 的 JSON 里用正斜杠或转义反斜杠）：

```json
{
  "mcpServers": {
    "asof": {
      "command": "npx",
      "args": [
        "-y", "github:tivver/asof-mcp",
        "--root", "/absolute/path/to/my-memory",
        "--mode", "worker"
      ]
    }
  }
}
```

### 3. 配一个 curator

在**另一个**模型会话里，使用 `init` 打印的 `asof-curator` 配置（同一段配置改 `--mode curator`），并使用内置的 `asof_curate` 提示词（如果 MCP 宿主支持 prompts）或 [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md) 里的模板。可以在攒了一批笔记后跑、在一个工作会话结束时跑，或按你定的节奏跑。它读最近的笔记，重写受影响的快照。**没有任何东西会自动去调模型**：asof-mcp 是存储和权限边界，模型由你的宿主提供。

想固定版本？把 `github:tivver/asof-mcp` 换成 `github:tivver/asof-mcp#<commit-or-tag>`。

## 你能得到什么

- **两层都是纯 Markdown。** 历史保持不可变；现状放在按领域划分的快照里，新会话不用翻日志就能接上。
- **由工具强制的角色。** worker 会话启动的服务器不暴露写快照的工具；curator 会话才拿到所需的写工具。
- **自带提示词。** 支持 MCP prompts 的宿主能直接拿到 `asof_worker`（工作会话指南）和 `asof_curate`（curator 流程），和工具一样按模式过滤。
- **curator 补读成本低。** `memory_list({ layer: "notes", since: <快照的 verified_at> })` 只返回快照之后创建的笔记，curator 不用重扫整本日志。
- **对 Prompt Cache 友好。** 快照索引是 `asof://state-index` MCP 资源，设计成会话开始时读一次，然后冻结进提示词。搜索和列表仍实时读盘，所以新写入马上可见，又不用改缓存前缀。
- **朴素、耐用的存储。** 没有 SQLite、向量库、embedding API 或守护进程；唯一运行时依赖是 `@modelcontextprotocol/sdk`。写入走跨进程锁和原子替换；删除用墓碑；排序只读 frontmatter 时间戳，从不读文件系统 `mtime`；坏文件会被跳过并显式告警。

## 它刻意不做的事

- **不发 npm registry 包。** 分发方式是 `npx github:tivver/asof-mcp` 或 clone；项目在 GitHub 上维护，不背逐版本发 registry 的包袱。
- **不内置 LLM，也不自动整理。** 服务器只强制谁能写什么；worker 和 curator 会话由你的 MCP 宿主运行。不配 curator，你得到的是可搜索的只追加日志，不会自己更新的快照。
- 没有 embedding、向量库、自动事实抽取或 LLM 调用。排序是词法的、确定性的。
- 没有鉴权、多租户隔离或网络传输。它是本地 stdio 服务器，操作你自己控制的目录。
- 不做物理删除、撤销或备份。墓碑只是 Markdown 里的标记；想保留快照改写史请用 Git。
- 不保证快照一定正确。它记录 `verified_at` 和 `sources`，让细心的读者能判断新鲜度；保持真实靠 curator 的纪律。

## 文档

- [`docs/SPEC.md`](docs/SPEC.md) —— 完整技术规格：落盘格式、每个工具、命令行选项、打分、锁与失败语义（英文）。
- [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md) —— 给独立 curator 会话的提示词模板（英文）。
- [`examples/field-notes/README.zh-CN.md`](examples/field-notes/README.zh-CN.md) —— 随包示例记忆的来源、脱敏与残余风险（[English](examples/field-notes/README.md)）。

要改代码：克隆仓库后运行 `npm install`、`npm run build`、`npm test`。

## 许可证

[MIT](LICENSE) © 2026 tivver
