# dsh-session-health

会话健康监控：把「这个会话快撑不住了，该准备交接单 / 该换新会话」变成侧栏里一眼可见的信号。

## 在新电脑上安装

源码仓库：<https://github.com/kelebao/dsh-session-health>

只需要一个仓库、一条安装命令，不需要额外装别的插件。仓库里已经带着交接单模板、图标、双语显示名、说明文档和实机截图，clone 下来的整个文件夹就是完整插件，可以直接拷贝或压缩带走。

第一步，把仓库下载到本机任意一个固定目录（目录名和位置随意，但不要放在临时目录里，因为安装后 profile 会长期引用这个路径）：

```bash
git clone https://github.com/kelebao/dsh-session-health.git
```

第二步，在 DSH 里执行安装（把路径换成刚才 clone 出来的实际绝对路径）：

```
plugin_manager action=install_bundle target=<clone 出来的 dsh-session-health 目录绝对路径>
```

Windows 例子：`target=D:\tools\dsh-session-health`。返回 `enabled: true / changed: true / application: applied` 就是装好了。插件会以 `link:` 方式登记到当前 profile，源码目录保持原样，改代码后通过重载生效。

第三步，确认生效：侧栏导航出现「会话健康」，面板能列出会话；也可以直接访问 `http://127.0.0.1:<DSH 端口>/plugin/session-health/snapshot`，返回一段 JSON 即表示 Host 半正常。

**软件大更新后插件不见了怎么办**：桌面端更新会重跑整个 profile 的依赖安装，有时会把这条 `link:` 依赖从 `package.json` 的 `dependencies` 和 `dsh.profile.bundles` 两处抹掉，界面上插件就消失了，但源码目录不会丢。把上面第二步的安装命令再跑一次即可恢复，不需要重新 clone。

不需要 DSH 时想卸载：从 profile 的 `package.json` 里同时删掉 `dependencies` 中的 `dsh-session-health` 与 `dsh.profile.bundles` 中的 `dsh-session-health` 两项即可。

## 它做什么

Host 半每次被请求时，遍历所有已存储的 Session，取四组指标：

| 指标 | 来源 | 含义 |
| --- | --- | --- |
| `sizeBytes` | `sessionPersistence.list()` 的 `sizeBytes` | 会话日志（`session.v4.jsonl.zstd`）体积 |
| `eventCount` | 同上 `eventCount`，冷会话回退 live `session.seq` | 日志里记录的事件条数 |
| `snapshotCount` | 遍历 `%USERPROFILE%\.dsh\rewind-snapshots\<id>\` 统计文件总数 | rewind 快照文件数 |
| `pressureRatio` | `tokenMeter.contextPressure(session)` 或投影缓存里的 `pressureTokens / contextWindow` | 最近一次请求的提示词占上下文窗口的比例 |

四项分别按 warn / danger 阈值分级，取最严重的一档作为该会话的 `level`，并把触发原因放进 `reasons`。子代理会话（`header.origin === 'subagent'`）与已归档会话（`workspaceRegistry.archivedSessionIds`）不参与，后者数量记在 `counts.archivedHidden`。冷会话（未加载进内存）的标题与上下文压力从 `sessionProjectionCache` 回退读取，读不到就显示「—」。

默认阈值（可在 patch 的 `config` 里覆盖）：

| 项 | warn | danger |
| --- | --- | --- |
| 日志体积 | 20 MB | 40 MB |
| 事件数 | 10 000 | 20 000 |
| 快照数 | 5 000 | 10 000 |
| 上下文压力 | 65% | 85% |

快照计数只在日志体积已过 warn 线的会话上采样，且每次采样间隔不少于 5 分钟；单次遍历有 10 000 个文件的预算上限，达到上限记为「10,000+」（`snapshotCountCapped`）。

Client 半把结果画在三处：

1. **侧栏行状态点**（`sidebar.session.row.trailing`）——黄色点＝准备交接，红色点＝该换新会话，悬停显示具体原因。健康会话不画点。
2. **侧栏行着色**——直接改行元素上已有的 `border-inline-start-color`（行本来就有 3px 的 paint-inset 透明边框，所以不会挤动布局），并加一层极淡的同色底纹、标题同色。
3. **信息面板**（`sidebar.panellist` 图标 + `main` 面板）——按严重程度排序的会话卡片，显示标题、日志体积、事件数、快照数、上下文占比、触发原因与工作目录。
4. **「项目交接下发」按钮**——两处入口：①面板里 level 为黄色或红色的卡片，在「上下文」那一格后面多出一个红字按钮；②会话页头部右侧工具区（`conversation.session.header.utilities`，在 ⋯ 菜单旁边）也有一个红色描边按钮，只在当前会话是黄/红时出现。两处点击后都在输入框里放好 `@项目交接单模板.md` 的文件引用加一句「按《项目交接单模板》生成交接单」，直接回车就能让模型按模板产出交接单。健康会话没有这两个按钮。

面板顶部在总数旁边会显示「已隐藏 N 个已归档会话」，方便确认归档过滤生效。

5. **「删除」按钮**——面板每张卡片（不论健康还是告警）都有一个「删除」。点一下先展开确认条，确认后由 Host 删掉该会话的三类落盘产物：会话日志目录、`rewind-snapshots/<id>/`、`session_projcache/sessions/<id>.json`，并回报实际回收的字节数。

删除有两条保护：

- **请求必须带确认**：`POST` body 里 `confirm` 不为 `true` 时 Host 直接 400 拒绝，不会碰文件。
- **开着的会话不静默删**：会话仍是当前窗口里的 live Session 时，Host 返回 409，面板提示「该会话还开着」并给出「强制删除」——强制删除只清磁盘，内存里的会话在重启前仍然可见，而且继续在里面发消息可能让日志重新落盘。

## 交接单模板

模板随插件一起分发，源文件在 `assets/项目交接单模板.md`，安装到别的机器时跟着插件目录走，不需要另外拷贝。

- 默认读取插件自带的这份；Host 半在启动时探测它是否可读，结果放在 snapshot 的 `handoff` 字段里（`available` / `source` / `bundled`）。
- 想换成自己的模板：在 patch 的 `config.handoffTemplatePath` 填一个绝对路径即可，Client 半会用 Host 报回来的路径去生成引用。
- 模板本身也通过只读路由取回，方便别的工具复用：`GET /plugin/session-health/snapshot/handoff-template`（`text/markdown`）。

## 数据接口

Host 半暴露四条路由：三条只读（snapshot 清单、随插件分发的交接单模板、内存态诊断报告 `GET …/snapshot/diag`，返回最近 40 条 `panel-click` / `open-session-*` / `dock-*` / `panel-delete-*` 条目），一条写操作（删除）。只读路由用 `resource` 形式，只接受 `GET` / `HEAD`；删除必须收 `POST`，所以用 `handler` 形式的原生路由。

```
POST /plugin/session-health/snapshot/delete
Content-Type: application/json

{ "sessionId": "session-…", "confirm": true, "force": false }
```

| 情况 | 状态码 | 响应 |
| --- | --- | --- |
| 成功 | 200 | `{ "ok": true, "sessionId": "…", "removed": { "log": 93000000, "snapshots": 0, "projection": 166624 }, "failed": [] }` |
| 部分失败 | 500 | 同上，但 `ok: false`，失败的类别在 `failed` 里 |
| 非 `POST` | 405 | `allow: POST` |
| body 不是 JSON / `sessionId` 不合规 / 缺 `confirm` | 400 | `{ "error": "invalid-body" \| "invalid-session-id" \| "confirmation-required" }` |
| 会话还开着且未强制 | 409 | `{ "error": "session-live", "live": true, … }` |

`removed` 里的数值是删除前实测的字节数（目录递归求和），不是估算。

```
GET /plugin/session-health/snapshot
```

返回：

```json
{
  "generatedAt": 1760000000000,
  "thresholds": { "warnBytes": 20971520, "dangerBytes": 41943040, "warnEvents": 10000, "dangerEvents": 20000, "warnSnapshots": 5000, "dangerSnapshots": 10000, "warnPressure": 0.65, "dangerPressure": 0.85 },
  "counts": { "total": 12, "danger": 2, "warn": 3, "ok": 7, "archivedHidden": 4 },
  "handoff": { "available": true, "bundled": true, "source": "…\\assets\\项目交接单模板.md", "route": "/plugin/session-health/snapshot/handoff-template" },
  "sessions": [
    {
      "id": "…",
      "title": "优化悬浮窗口查看器UI",
      "cwd": "D:\\work\\app",
      "createdAt": "…",
      "sizeBytes": 92274688,
      "eventCount": 41230,
      "snapshotCount": 10000,
      "snapshotCountCapped": true,
      "pressureTokens": 118000,
      "contextWindow": 128000,
      "pressureRatio": 0.9218,
      "live": true,
      "level": "danger",
      "reasons": [{ "code": "log", "level": "danger", "value": 92274688 }]
    }
  ]
}
```

结果在 Host 内存里缓存 5 秒，并发的 Client 轮询会复用同一个 pending Promise。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖：

```yaml
- id: session-health
  config:
    warnBytes: 31457280
    dangerBytes: 52428800
    warnPressure: 0.7
    dangerPressure: 0.88
    cacheMs: 5000
```

可配项：`routePath`、`cacheMs`、`warnBytes`、`dangerBytes`、`warnEvents`、`dangerEvents`、`warnSnapshots`、`dangerSnapshots`、`warnPressure`、`dangerPressure`、`rewindRoot`、`rewindSampleMs`、`snapshotBudget`、`handoffTemplatePath`、`sessionsRoot`、`projectionRoot`、`diagLimit`。后三个默认指向 `%USERPROFILE%\.dsh\sessions`、`%USERPROFILE%\.dsh\storages\session_projcache\sessions`，只有在自定义了存储位置时才需要改。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半：测量 + 只读 JSON 路由 |
| `client.js` | Client 半：状态点、行着色、面板、交接下发按钮 |
| `cordis.patch.yml` | bundle 插入行 |
| `locale/en.json`、`locale/zh.json` | 插件显示名与描述 |
| `icon.svg` | 面板图标（仪表盘） |
| `assets/项目交接单模板.md` | 随插件分发的交接单模板 |

## 测试

两半都有离线 harness，不需要浏览器或运行中的 Host：

```bash
node test/host-harness.mjs    # 27 例：分级、排序、回退、快照计数、归档过滤、四条路由（snapshot/handoff-template/delete/diag）、删除的 405/400/409/强制/非法 id
node test/client-harness.mjs  # 20 例：五处注册、着色规则、面板排序、下发流程（面板与头部两条入口）、归档提示、删除流程（确认/409 强制/失败）、双语
```
