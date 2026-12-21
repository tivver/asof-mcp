# asof-mcp

[English](README.md) | **简体中文**

**在只追加的 Markdown 日志之上，维护「截至此刻」的状态快照。**

`asof-mcp` 是一个本地运行、零数据库的 [Model Context Protocol（MCP）](https://modelcontextprotocol.io/) 记忆服务器，面向 AI agent。它把**发生过什么**（`notes/`，只追加的日志）和**现在什么是真的**（`state/`，每个领域一份精炼快照）分开存放，全部是你能直接读、能改、能用 Git 管版本的纯 Markdown 文件。

> **版本 0.2.0。** 源码在 GitHub 上，可以直接用 `npx` 从本仓库拉起来。**刻意不发布到 npm registry**——没有 `npm install asof-mcp` 这种需要逐版本维护的包；GitHub `main` 就是发行版。

## 快速开始 —— 大约一分钟

需要 **Node.js 20+** 和 **Git**。`npx` 第一次运行时会拉取本仓库并构建（需要联网，可能要等一会儿）；之后走缓存。它不会在后台常驻任何东西。

> **供应链提示。** `npx github:` 这种写法会把代码从 GitHub 下载下来，在你的机器上执行依赖安装和构建脚本（`prepare` → `tsc`），然后以你的用户权限启动一个本地 MCP 服务器，读写你传给 `--root` 的目录下的文件。请只运行你信任的仓库版本；需要可复现的代码时固定到某个 commit 或 tag。asof-mcp 不会给这个进程加沙箱；服务器本身在运行时不发起任何网络请求。

### 1. 创建记忆根目录

```bash
npx -y github:tivver/asof-mcp init ./my-memory
```

`init` 会创建目录，并填入随包的 **field-notes 演示记忆**：一份入门 `core.md`、2 份快照和 12 条短笔记。它会打印绝对路径，以及可以直接粘贴的客户端配置。

- 想要一份空白记忆？`npx -y github:tivver/asof-mcp init ./my-memory --empty` 只创建 `notes/`、`state/` 和一份简短的入门 `core.md`，没有别的。
- `init` 默认拒绝非空目录。`--force` 允许它在已有目录里只补缺失的起手文件，已有文件绝不覆盖。
- 不给目录时默认用 `./asof-memory`。

### 2. 以 worker 身份接入 MCP 客户端

用 `init` 打印出来的**绝对路径**（Windows 的 JSON 里用正斜杠或转义反斜杠）：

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

重启或重载 MCP 客户端。worker 可以搜索和读取两层，列出快照和笔记，并追加新笔记。接上演示库，它立刻就有 2 份快照、12 条笔记可用（`core_read` 也可用）。

### 3. 给它配一个 curator —— 让「现状」保持最新的那一环

worker **刻意不能**写快照。你追加的笔记马上就能被搜到，但把它们整理成「现在什么是真的」是另一项工作，交给另一个独立的模型会话：

```json
{
  "mcpServers": {
    "asof-curator": {
      "command": "npx",
      "args": [
        "-y", "github:tivver/asof-mcp",
        "--root", "/absolute/path/to/my-memory",
        "--mode", "curator"
      ]
    }
  }
}
```

把这段配置用在**另一个会话**里（不要是你正在干活的那个），并给它 [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md) 里的提示词模板。可以在攒了一批笔记之后跑，也可以在一个工作会话结束时跑，或者按你自己安排的节奏跑。它读最近的笔记，重写受影响的快照。**没有任何东西会自动去调模型**：asof-mcp 是存储和权限边界，模型由你的宿主提供。

想固定到某个具体版本？把 GitHub 说明写成 `github:tivver/asof-mcp#<commit-or-tag>`。

## 你能得到什么

- **两层，都是纯 Markdown**
  - `notes/` —— **只追加的事件日志**。决定、事故、实验、更正。写一次就定下；过时的事实被新笔记取代，而不是抹掉。
  - `state/` —— 每个领域一份**物化快照**，描述核对日期当时的地面真相。验收标尺只有一句：新会话不用翻历史，读完快照就能接着干。
- **按角色隔离的写权限，由工具句柄强制执行**
  - `--mode worker`：日常会话和工程会话可以读全部内容、追加笔记，但它们的服务器根本不暴露写 `state/` 的工具。
  - `--mode curator`：专门的复盘/整理会话拿到 `state_write` 和 `memory_delete`。
  - `--mode full`：再加上 `core_write`，留给可信的 `core.md` 操作者。
- **对 Prompt Cache 友好**：快照索引是一个 MCP 资源（`asof://state-index`），设计成会话开始时读一次，然后冻结在提示词里。搜索和列表仍然实时读盘，所以新写入马上能被发现，又不用改动已缓存的前缀。
- **朴素、耐用的存储**：没有 SQLite、没有向量库、没有 embedding API、没有守护进程。唯一运行时依赖是 `@modelcontextprotocol/sdk`。跨进程锁文件、原子替换（临时文件 → `fsync` → `rename`）、用墓碑代替物理删除、用 frontmatter 时间戳代替文件系统 `mtime`、用显式报错代替静默返回空结果。

## 为什么这样设计

长期运行的 agent 记忆很快就会遇到两种失效：

1. **过时事实和当前事实打架。** 旧决定和推翻它的新决定一起被检索出来，agent 不知道该信哪个。
2. **自己维护的摘要膨胀成施工流水账。** 当干活和写总结的是同一个会话时，沉没成本就开始作祟——每一步调试弯路都觉得「以后可能用得上」，10 KB 的现状摘要能膨胀成 60 KB 的逐步回放。

`asof-mcp` 用结构而不是「请模型自觉」来治这两件事：现状只放在由专门 curator 重写的快照里，原始历史留在 worker 追加的笔记里。随包的示例就是一份真实的长期记忆的脱敏切片，那些教训是它自己踩出来的。

## `init` 命令

```text
asof-mcp init [<dir>] [--empty] [--force]
```

| 选项 | 作用 |
|---|---|
| `<dir>` | 目标记忆根目录。缺失的父目录会创建。默认 `./asof-memory`。 |
| （不带选项） | 复制随包的 field-notes 演示：`core.md`、`state/` 下 2 份快照、`notes/` 下 12 条笔记。不会往你的目录里写 README、代码或配置。 |
| `--empty` | 只创建 `notes/`、`state/` 和一份简短的入门 `core.md`。没有示例笔记或快照。 |
| `--force` | 允许目标是非空的已有目录。只复制或创建缺失的文件；已有的 `core.md`、笔记或快照绝不覆盖。 |

目标若是文件、软链接，或非空目录（且没给 `--force`），`init` 会拒绝；`notes`/`state` 条目存在但不是真目录时也拒绝。演示文件就是普通记忆文件：留着当试验场、自己改，或者另起一个干净的根目录正式用。

## 从源码使用（开发）

只有要改代码时才需要 clone 下来构建；上面的 `npx github:` 方式安装时已经通过包的 `prepare` 脚本自动构建过。

```bash
git clone https://github.com/tivver/asof-mcp.git
cd asof-mcp
npm install
npm run build
npm test
node dist/cli.js --help
node dist/cli.js init /tmp/try-asof          # 任意路径；不带 --empty 就复制演示
node dist/cli.js --root /tmp/try-asof --mode worker
```

本地开发用的配置，把 `"command": "npx", "args": ["-y", "github:tivver/asof-mcp", ...]` 换成 `"command": "node", "args": ["/absolute/path/to/asof-mcp/dist/cli.js", ...]` 即可。

随包的 [`examples/field-notes`](examples/field-notes/README.zh-CN.md)（[English](examples/field-notes/README.md)）是**一段真实的长期助手记忆经脱敏、改写后的切片**，按 asof 格式导出——不是虚构的玩具数据。它包含两份快照、十二条笔记和一份短的 `core.md`；`init` 复制的正是这些记忆文件（不含说明文档）。

## 记忆目录结构

```text
<MEMORY_ROOT>/
├── core.md                     # 可选的跨领域硬规则（有硬字符上限）
├── state/                      # 按领域覆写：当前真相
│   ├── backend-api.md
│   └── deployment.md
├── notes/                      # 只追加日志：发生过什么
│   ├── 20261221-101500-switch-to-wal.md
│   └── 20261221-143022-rollback-cache-ttl.md
├── audit.jsonl                 # 只追加的写入审计（首次写入时创建）
└── .asof.lock                  # 写锁（只在写者持锁期间存在）
```

### 笔记 frontmatter

```yaml
---
id: 20261221-101500-switch-to-wal
title: Switch session store to WAL mode
tags: storage, sqlite, concurrency
created: 2026-12-21T10:15:00.000Z
deleted: false
---
```

- `id` 等于去掉 `.md` 的文件名。自动生成的 id 用本地时间 `YYYYMMDD-HHMMSS` 加 slug；如果同一秒内该 id 已被占用，就追加 `-2`、`-3`……。`state-` 前缀保留给快照 id：手写笔记的 id 若以 `state-` 开头，会被判无效、告警并跳过，因为按 id 查找会把它路由到 `state/`。
- `tags` 是不带 `#` 的逗号分隔关键词。写入时去掉前导 `#`、修剪空白、按大小写不敏感去重。标签里含逗号或换行会被拒绝。
- `created` 是 UTC ISO-8601。`deleted: true` 是墓碑，见下文。
- 墓碑之后文件还会带 `deleted_at` 和 `deleted_reason`。

### 快照 frontmatter

```yaml
---
layer: state
domain: backend-api
status: active
verified_at: 2026-12-21T18:00:00.000Z
sources: 20261221-101500-switch-to-wal, 20261221-143022-rollback-cache-ttl
---
```

- 文件名是 `<domain>.md`，稳定 id 是 `state-<domain>`。域名匹配 `[a-z0-9][a-z0-9-]{0,63}`。
- 手写文件里 `layer: state`、`domain`、`status`、`verified_at` 必填；`sources` 可选，逗号分隔。`state_write` 会替你生成规范 frontmatter，它的 `content` 参数只是 Markdown **正文**。
- 索引按 `verified_at` 降序、再按 domain 排。快照的可信程度只到它的核对日期为止。

frontmatter 方言刻意保持扁平：一行一个 `key: value`，只有标量。这种形状是合法 YAML，但嵌套映射/列表和多行块标量会被拒绝，而不是误读。

## MCP 界面

### 工具与模式

| 工具 | `worker` | `curator` | `full` | 用途 |
|---|:---:|:---:|:---:|---|
| `memory_search` | ✓ | ✓ | ✓ | 对两层做 BM25 关键词搜索，快照加权、笔记按时间衰减 |
| `memory_read` | ✓ | ✓ | ✓ | 按精确 id 读笔记或快照；长正文按 Unicode 字符分页 |
| `memory_list` | ✓ | ✓ | ✓ | 列出快照索引（默认）或最近的有效笔记 |
| `memory_append` | ✓ | ✓ | ✓ | 往 `notes/` 追加一条新的不可变笔记 |
| `state_write` | — | ✓ | ✓ | 原子创建/替换 `state/` 下的一份快照 |
| `memory_delete` | — | ✓ | ✓ | 给笔记打墓碑并记原因；快照不能墓碑 |
| `core_read` | ✓ | ✓ | ✓ | 读 `core.md`；文件不存在返回 `exists: false` |
| `core_write` | — | — | ✓ | 替换 `core.md`；超限写失败并返回 `LIMIT_EXCEEDED` |

工具列表在服务器启动时就按模式过滤。worker 即使绕过 `tools/list` 直接按名字调 curator 专用工具，也会收到 `TOOL_NOT_AVAILABLE`。模式是 MCP 工具面的边界，不是操作系统权限：能直接改文件、或自己用 `--mode full` 启动服务器的人都在边界之外。如果不信任的本地进程共享这个记忆根目录，请用操作系统的文件权限。

### 资源

| URI | 内容 |
|---|---|
| `asof://state-index` | JSON `{ snapshots: [...] }` —— 所有有效快照的摘要，最新核对的在前。设计成每个会话冻结进提示词一次。 |
| `asof://core` | 当前 `core.md` 文本（不存在时为空字符串）。 |

### 工具细节

**`memory_search({ query, limit?, layer? })`**
- `query` 非空字符串。`limit` 整数 1–100，默认 10。`layer` 为 `all`（默认）、`state`、`notes` 之一。
- 打分：小写词元与重叠汉字二元组；文档额外索引汉字单字，所以单字中文查询也能命中。BM25（`k1 = 1.2`、`b = 0.75`）作用在字段加权词频上：标题 ×3、标签 ×2、正文 ×1。快照没有单独的标题字段——它的 `domain` 就是标题，只在 ×3 处计一次，不会作为标签再计。快照分数乘以 `--state-weight`（默认 2.0）。笔记分数用 frontmatter 的 `created` 乘 `0.5 ^ (age_days / half_life_days)`；默认半衰期 90 天，设为 `0` 关闭衰减。未来时间的笔记不会被抬高到比新近创建的还高。
- 返回 `{ query, layer, count, results }`；每条命中含 `id`、`layer`、`title`、`date`、`score`、`snippet`，快照另带 `domain`，笔记另带 `tags`。`date` 对快照是 `verified_at`，对笔记是 `created`。
- 已墓碑的笔记被排除。命中只是**索引，不是全文**：凡是要据以行动的，都再用 `memory_read` 读原文。
- 如果扫描的层里跳过了解析失败或不可读的文件，`warnings` 会列出 `{ file, message }`。

**`memory_read({ id, offset?, length? })`**
- 精确的笔记 id 或 `state-<domain>` id。返回去掉 frontmatter 的正文与元数据（`layer`、`title`/`domain`、tags、日期、笔记的 `deleted` 等）。
- `offset` 默认 0；省略 `length` 读到末尾。单位是 Unicode 码点，不是 UTF-16 单元也不是字节。响应含 `total_chars`、`returned_chars`、`next_offset`（最后一页为 `null`）和 `truncated`。
- 已墓碑的笔记按精确 id 仍可读，并报告 `deleted: true`、`deleted_at`、`deleted_reason`。检索会藏起它们，但字节还在。

**`memory_list({ layer?, limit? })`**
- `layer`：`state`（默认）、`notes` 或 `all`。`limit`：整数 1–1000，默认 20，**只作用于笔记**。
- `state` 返回每份有效快照的摘要 `{ id, layer, domain, status, verified_at, sources, size_bytes }`。
- `notes` 返回最多 `limit` 条有效笔记 `{ id, layer, title, tags, created, size_bytes }`，按 `created` 从新到旧。
- `all` 在同一个 `items` 数组里先返回全部快照摘要，再返回最多 `limit` 条最近笔记。整体响应为 `{ layer, count, items, warnings? }`。

**`memory_append({ title, content, tags?, slug? })`**
- 生成带时间戳的 id 和规范 frontmatter，在持锁期间原子写入，并追加审计记录。返回 `{ id, layer: "notes", title, tags, created, bytes }`。
- `title` 去首尾空白并合并空白。`content` 必填且为非空 Markdown。`tags` 是字符串数组。可选 `slug` 必须匹配 `^[a-z0-9][a-z0-9-]{0,47}$`；不给就从标题里的 ASCII 字符推导（没有 ASCII 字符时为 `note`）。
- 通过这个 API，笔记是不可变的：没有工具能改笔记的正文或标题。写错了就追加一条明确推翻/更正它的新笔记；`memory_delete` 只用于真正的错误或脱敏。

**`state_write({ domain, content, sources?, status?, verified_at? })`** *（curator、full）*
- 原子创建或替换 `state/<domain>.md`。`status` 默认 `"active"`；`verified_at` 默认现在；`sources` 是可选的笔记 id 数组。
- 返回 `{ id, layer: "state", domain, status, verified_at, sources, chars, bytes, warning? }`。快照超过 16 KiB（16,384 字节）仍会写入，但带一条 `warning`，提示精简或拆分领域。绝不静默截断。

**`memory_delete({ id, reason })`** *（curator、full）*
- 只针对笔记。把笔记 frontmatter 重写为 `deleted: true`、`deleted_at`、`deleted_reason`，正文原始字节保留不动，原因记入 `audit.jsonl`。返回 `{ id, layer: "notes", deleted: true, already_deleted, deleted_at }`。重复调用是幂等的，不会覆盖第一次的墓碑。
- `state-*` id 会被以 `FORBIDDEN` 拒绝。如果内容本身敏感，打墓碑还不够——之后请自己把字节从磁盘上移除。

**`core_read()`** *（所有模式）* 返回 `{ exists, content, chars, limit, within_limit }`。**`core_write({ content })`** *（仅 full）* 原子替换 `core.md`；上限默认 3,000 个 **Unicode 字符**，可用 `--core-limit` 设置。超限返回 `LIMIT_EXCEEDED`，并让之前的文件逐字节保持不动。

错误结果使用 MCP `isError: true`，正文是 JSON `{ "error": { "code", "message" } }`。稳定错误码包括 `INVALID_ARGUMENT`、`NOT_FOUND`、`INVALID_FRONTMATTER`、`FORBIDDEN`、`LOCK_TIMEOUT`、`LIMIT_EXCEEDED`、`TOOL_NOT_AVAILABLE`、`IO_ERROR`、`CONFLICT`。

## 命令行选项

```text
asof-mcp init [<dir>] [--empty] [--force]   创建可直接使用的记忆根目录
asof-mcp --root <dir> [options]             以 stdio 运行 MCP 服务器

--root <dir>                  记忆根目录（或环境变量 ASOF_MEMORY_ROOT；--root 优先）
--mode <worker|curator|full>  工具面（默认 worker）
--state-weight <number>       快照分数倍数，> 0（默认 2.0）
--core-limit <number>         core.md 硬上限，单位 Unicode 字符（默认 3000）
--notes-half-life-days <n>    笔记时间衰减半衰期；0 关闭（默认 90）
-h, --help                    帮助（退出码 0）；`asof-mcp init --help` 看初始化器
-V, --version                 版本（退出码 0）
```

`--flag value` 和 `--flag=value` 都接受。配置无效时退出码 2，并把用法打到 stderr。服务器的 stdout 只用于 MCP 协议消息；告警和致命错误走 stderr。

## 硬规则与失败语义

- **只有 `ENOENT` 才表示空。** 缺 `notes/`、`state/` 或 `core.md` 是空状态。`ENOTDIR`、权限错误和其他 I/O 失败会显式报错，绝不伪装成「没有数据」。
- **不跟随符号链接。** 扫描忽略链接条目，`notes/` 和 `state/` 本身必须是真目录（被链接的层报 `IO_ERROR`，绝不成为逃出根目录的路径）。按文件直接寻址的操作（`memory_read`、`memory_delete`）把软链、junction 和其他非普通文件一律当 `NOT_FOUND` 拒绝；`core_read`/`core_write` 对非普通 `core.md` 返回 `FORBIDDEN`。在缺失的根目录上删除缺失的笔记返回 `NOT_FOUND`，不创建任何东西。获取写锁时的原生文件系统错误报 `IO_ERROR`，不会漏成内部错误。
- **坏文件互相隔离。** 单条损坏的笔记或快照被跳过并告警（在工具结果的 `warnings` 里，同时写 stderr），索引其余部分照常提供。必填字段违规包括：`created` 或 `verified_at` 缺失/无法解析、笔记 id 以保留的 `state-` 前缀开头、`id` 或 `domain` 与文件名不符、快照缺少 `layer: state` 或 `status`、`deleted` 非法。
- **只信 frontmatter 时间戳。** 排序、索引展示和衰减都读 `created` / `verified_at`，从不用文件系统 `mtime` 表达语义，所以同步、检出或 touch 都不能改写历史。
- **原子替换。** 每次写操作都持有 `<root>/.asof.lock`，在目标同目录写唯一临时文件，`fsync`，rename 覆盖目标，再尽力 fsync 目录。Windows 上 rename 偶发 `EPERM`、`EACCES`、`EBUSY`（杀毒、索引器、并发读）时，按 10–40 ms 退避最多重试四次，之后才放弃。失败会清理临时文件。读者不会看到写了一半的笔记。
- **锁不偷走活着的写者。** 锁用独占打开（`wx`）创建，内容是 token、PID、主机名、创建时间。同一主机上以 PID 存活为准：活着的本地持有者最多等到锁超时（10 s），绝不因年龄被踢掉。死掉的本地 PID 立即回收。来自其他主机的锁、或读不懂的锁，只有超过 `staleMs`（30 s）才回收。判过期针对的是具体字节：回收前先复核路径里是否仍是最初判定过期时那串内容，不是就原样退回、什么都不移动；rename 之后也只把移走的字节和那份捕获的快照比较，绝不拿路径的新读取当「观察值」。中途换了新持有者时，恢复新锁而不是删除。超时返回 `LOCK_TIMEOUT`；什么都没写。
- **审计轨。** 成功的 `memory_append`、`state_write`、`memory_delete`、`core_write` 会往 `audit.jsonl` 追加一行 JSON（时间、动作、id/domain、mode、大小或原因）。它是写入日志，不是备份。

## 例子：worker → curator 交接

1. worker 会话遇到锁争用问题，调 `memory_append` 写一条自包含的笔记。它不碰快照。
2. 之后，curator 会话（独立进程，`--mode curator`）读每个域 `verified_at` 之后的新笔记，读已有快照，核对矛盾，删掉过程叙述，并对受影响的领域——这里是 `backend-api`——调 `state_write`，`sources` 指向支撑它的那些笔记。
3. 下一个 worker 会话读 `asof://state-index` 或调 `memory_list`，再读 `state-backend-api`，从当前真相接着干。带过时结论的旧笔记还留在日志里，带着它的日期；只是今天的快照不再这样断言。

完整的 curator 提示词模板见 [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md)（英文）。

## 它刻意不做的事

- **不发 npm registry 包。** 分发方式是 `npx github:tivver/asof-mcp` 或 clone；项目在 GitHub 上维护，不背逐版本发 registry 的维护包袱。
- **不内置 LLM，也不自动整理。** 服务器只强制谁能写什么；worker 和 curator 两个会话由你的 MCP 宿主运行。不配 curator，你得到的是可搜索的只追加日志，不会自己更新的快照。
- 没用 embedding、向量库、自动事实抽取或 LLM 调用。排序是词法的、确定性的。
- 没有鉴权、多租户隔离或网络传输。它是本地 stdio 服务器，操作你自己控制的目录。
- 不做物理删除、撤销或备份。墓碑只是 Markdown 里的标记；想保留快照改写史请用 Git。
- 不保证快照一定正确。它记录 `verified_at` 和 `sources`，让细心的读者能判断新鲜度；保持真实靠 curator 的纪律。

## 文档与开发

- [`docs/SPEC.md`](docs/SPEC.md) —— 完整技术规格：落盘契约、打分公式、并发、`init` 行为与设计来历（英文）。
- [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md) —— 给独立 curator 会话复制粘贴的提示词模板（英文）。
- [`examples/field-notes/README.zh-CN.md`](examples/field-notes/README.zh-CN.md) —— 随包示例记忆的来源、脱敏范围与残余风险（[English](examples/field-notes/README.md)）。

```bash
npm run build        # tsc → dist/
npm test             # 先构建，再用 node --test 跑单元 + 集成测试
```

测试覆盖 frontmatter 往返、分词与排序、衰减与加权、分页、墓碑、硬上限、锁争用（含独立 OS 进程）、初始化器，以及三种模式的真实 MCP stdio 客户端。在 Windows 上的 Node 20.20.2 和 Node 24.21.0 都通过。

## 许可证

[MIT](LICENSE) © 2026 tivver
