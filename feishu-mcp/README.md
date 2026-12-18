# feishu-mcp

零浏览器依赖的 stdio MCP server：结构化读取**飞书多维表格（Bitable）**内容，面向「协作表格记录读取、筛选与附件查看」的日常工作流。

- **读表**：按数据表读取记录，输出 `[{_recordId, 字段名: 值, …}]`，字段值自动规范化成可读文本
- **跟着视图走**：默认遵循链接里的 `?table=...&view=...`，自动应用该视图的筛选与排序，并只输出视图可见列（与你在浏览器里看到的列表一致）；传 `view:"all"` 可读整表
- **值规范化**：单选/多选 → 选项中文名；人员 → 姓名数组；日期/创建时间/最后更新时间 → 表时区 `YYYY-MM-DD HH:mm:ss`；富文本 → 纯文本；附件 → `[{name,mimeType,size,token}]`；关联动态选项（`optionsRule`）也能映射出名称
- **筛选/搜索/增量**：`filter` 结构化条件（单选/多选/人员/日期/文本…）、`search` 全文关键词、`updatedSince` 按最后修改时间过滤、`recordIds` 精确取某几条、`offset/limit` 分页
- **大结果落盘**：`outputPath` 把筛选结果写成 JSON 文件，只返回路径+摘要，避免撑爆 Agent 上下文
- **附件下载**：`feishu_download_attachment` 把截图/视频/日志等附件下载到本地（按附件 token 或整条记录），返回本地文件路径给 Agent 直接查看验证
- **cookie 探活**：区分「cookie 过期」与「文档/表无权限」
- **只读**：只封装读取与附件下载接口，不提供新增/修改/删除记录

## 安装

```bash
npm install && npm run build   # esbuild 打包到 dist/index.js（单文件）
npm test                       # 单测：链接解析 / 值规范化 / 筛选 / 视图筛选 / 排序
```

## 准备飞书 Cookie

浏览器登录飞书（`*.feishu.cn`）→ 打开任意文档 → F12 → Network → 复制任意请求的 `Cookie` 请求头整串，写入：

- 环境变量 `FEISHU_COOKIE`，或
- `FEISHU_COOKIE_FILE` 指向的文件，或
- 默认路径 `./.mcp-local/feishu.cookie`（已 gitignore）

Cookie 是完整登录态，只发往你链接对应的飞书域名，不入库、不打日志。过期后用 `feishu_check_auth` 会返回 `cookie_expired`，重新复制即可。

## 接入 Agent（MCP 配置）

### Claude Code

项目根 `.mcp.json`：

```json
{
  "mcpServers": {
    "feishu-mcp": {
      "command": "npx",
      "args": ["-y", "feishu-mcp"],
      "env": {
        "FEISHU_COOKIE_FILE": "./.mcp-local/feishu.cookie",
        "FEISHU_URL": "https://你的域名.feishu.cn/wiki/xxx?table=tblxxx&view=vewxxx"
      }
    }
  }
}
```

### Codex CLI

编辑 `~/.codex/config.toml`（TOML 格式，键名是 `mcp_servers` 下划线）：

```toml
[mcp_servers.feishu-mcp]
command = "npx"
args = ["-y", "feishu-mcp"]
env = { FEISHU_COOKIE_FILE = "./.mcp-local/feishu.cookie", FEISHU_URL = "https://你的域名.feishu.cn/wiki/xxx?table=tblxxx&view=vewxxx" }
```

### OpenCode

项目根 `opencode.json`（注意差异：`mcp`、`command` 是数组、env 键名是 `environment`）：

```json
{
  "mcp": {
    "feishu-mcp": {
      "type": "local",
      "command": ["npx", "-y", "feishu-mcp"],
      "environment": {
        "FEISHU_COOKIE_FILE": "./.mcp-local/feishu.cookie",
        "FEISHU_URL": "https://你的域名.feishu.cn/wiki/xxx?table=tblxxx&view=vewxxx"
      },
      "enabled": true
    }
  }
}
```

### 本地源码接入

把 `command`/`args` 换成 `node` + 本仓库里的 `feishu-mcp/dist/index.js`（Windows 写 `C:/path/to/...`，正斜杠免转义）。例如在仓库根目录：

```json
{
  "mcpServers": {
    "feishu-mcp": {
      "command": "node",
      "args": ["./feishu-mcp/dist/index.js"],
      "env": {
        "FEISHU_COOKIE_FILE": "./.mcp-local/feishu.cookie",
        "FEISHU_URL": "https://你的域名.feishu.cn/wiki/xxx?table=tblxxx&view=vewxxx"
      }
    }
  }
}
```

### 注意事项

- TRAE / Cursor / Cline 等其他宿主用 Claude Code 的通用 `mcpServers` JSON 格式即可
- `FEISHU_URL` 预置默认文档链接后，工具调用免传 `url`（链接可以带 `?table=tbl...&view=vew...`，工具会自动解析 wiki 节点 → 对应的多维表格）
- cookie 优先级：工具入参 `cookie` > 环境变量 `FEISHU_COOKIE` > `FEISHU_COOKIE_FILE` > 默认 `./.mcp-local/feishu.cookie`
- `url` 也支持 `/base/{appToken}` 链接或直接传 base token（纯 token 时需通过 `FEISHU_URL` 提供域名）

## 工具

| 工具 | 作用 |
|---|---|
| `feishu_check_auth` | 探活 cookie（传 `url` 可顺带返回文档名与数据表清单；区分 cookie 过期 / 无权限） |
| `feishu_list_tables` | 列出多维表格内的全部数据表（id/name），标出 URL 中的当前表 |
| `feishu_get_table_schema` | 查看表的字段（含选项 id↔名称）与视图（可见字段/筛选/排序，含中文释义） |
| `feishu_read_records` ⭐ | 读记录（主工具）：视图跟随、规范化值、选列、结构化筛选、关键词搜索、按更新时间过滤、分页、`outputPath` 落盘 |
| `feishu_download_attachment` | 下载附件到本地：传附件 `token` 下载单个，或传 `recordId` 下载该记录全部附件；返回本地文件路径 |

### `feishu_read_records` 关键参数

| 参数 | 说明 |
|---|---|
| `url` / `table` / `view` | 文档链接（默认用 `FEISHU_URL`）/ 表名或表 id（默认 URL 的 `table`）/ 视图名或视图 id（默认 URL 的 `view`） |
| `view: "all"` | 忽略 URL 视图：读整张表（含视图隐藏字段、未过滤记录） |
| `fields` | 只返回这些列（字段名或字段 id）；默认：有视图用视图可见字段，否则全部字段 |
| `filter` | 条件数组（AND）：`{field, op, value}`；`op` ∈ `eq / neq / contains / not_contains / gt / gte / lt / lte / in / not_in / empty / not_empty` |
| `search` | 对所有字段的规范化文本做不区分大小写子串搜索 |
| `updatedSince` | 只返回记录最后修改时间 ≥ 该时间的记录（ISO 日期字符串如 `2026-12-01` 或时间戳） |
| `recordIds` | 只取指定 `rec...` 记录 |
| `offset` / `limit` | 在筛选+排序之后切片；默认 `limit=100`，`0`=不限；传 `outputPath` 且未传 `limit` 时默认不限 |
| `outputPath` | 落盘 JSON：传目录 → `<表名>.json`；传 `.json` 路径 → 按完整路径（非法字符自动替换）。只返回路径+摘要 |

### `feishu_download_attachment` 关键参数

| 参数 | 说明 |
|---|---|
| `token` | 附件 token（`feishu_read_records` 输出的附件项里的 `token` / `attachmentToken`），下载单个附件 |
| `recordId` | 记录 id（`rec...`）；不传 `token` 时下载该记录的全部附件 |
| `field` | 可选，附件字段名或字段 id（如 `"附件字段"`），限制只处理该字段 |
| `outputPath` | 输出目录（默认 `./.mcp-local/feishu-attachments`）；**单附件**时也可传完整文件路径（如 `D:/tmp/attachment.png`） |
| `fileName` | 可选，单附件时的文件名覆盖（非法字符自动替换） |

- 图片/视频保存后可直接交给 Agent 的看图/看媒体工具（如 `Read`）查看；txt/日志/崩溃日志可直接 `Read`
- 同一单元格多个附件且重名（如两张 `image.png`）时，自动用 token 前缀区分文件名，不互相覆盖
- 多附件中个别下载失败会记入 `failed` 数组，其余继续下载；单附件失败直接返回错误

### 使用示例

```jsonc
// 1. 按条件筛选（先读 schema 确认字段名与选项名）
{
  "filter": [
    { "field": "字段A", "op": "eq", "value": "选项A" },
    { "field": "字段B", "op": "eq", "value": "值B" }
  ]
}

// 2. 最近一个月更新过的记录
{
  "updatedSince": "2026-11-17",
  "filter": [
    { "field": "字段C", "op": "in", "value": ["值1", "值2"] },
    { "field": "字段A", "op": "neq", "value": "选项B" }
  ],
  "fields": ["字段A", "字段B", "字段C", "附件字段"]
}

// 3. 全文搜某个关键词
{ "search": "关键词" }

// 4. 结果太多：落盘完整 JSON，再让 Agent 按文件处理/总结
{ "filter": [{ "field": "字段A", "op": "neq", "value": "选项B" }], "outputPath": "./.mcp-local/filtered-records.json" }

// 5. 下载某条记录的全部附件（或只下载某个 token）到本地查看
{ "recordId": "recExampleRecord001", "outputPath": "./.mcp-local/feishu-attachments" }
{ "token": "tokExampleAttachment001", "outputPath": "D:/tmp/attachment.png" }
```

### 关于视图筛选/排序

飞书 Web 端的列表视图（如「示例视图」）会在客户端应用视图的 `filterInfo`（如按日期/选项条件过滤）和 `sortInfo`（如按某字段升序）。本 MCP 会把表内记录取回后在本地按相同规则筛选/排序，输出与浏览器视图一致；`feishu_get_table_schema` 会显示视图的筛选条件与排序字段。遇到暂不支持的视图条件会在结果 `warnings` 中提示并忽略该条件（不会悄悄少数据而不知情）。

### 值规范化说明

| 字段类型 | 输出 |
|---|---|
| 文本（1） | 拼接后的纯文本字符串（空 → `null`） |
| 数字（2）/ 复选框（7） | 数字 / 布尔 |
| 单选（3） | 选项名；选项表缺失时原样返回 id |
| 多选（4） | 选项名数组 |
| 人员（11） | 姓名数组（如 `["用户A"]`） |
| 日期/创建时间/最后更新时间（5 / 1001 / 1002） | 表时区 `YYYY-MM-DD HH:mm:ss` 字符串 |
| 附件（17） | `[{ name, mimeType, size, token }]`（`token` 传给 `feishu_download_attachment` 可下载到本地） |
| 按钮/其他（3001 等） | 原样值或 `null` |

## 接口说明（实现备注）

- wiki 链接解析：`GET /space/api/wiki/v2/tree/get_node/?wiki_token=...` → `obj_token`（须为多维表格 `obj_type=8`）
- 表清单：`GET /space/api/bitable/{appToken}/client_vars` → `gzipSchema` 解压
- 表 schema：`GET /space/api/v1/bitable/{appToken}/clientvars?tableID=...` → `table` 解压（字段/选项/视图；`cascadeProxyFieldMap` 合并关联动态选项）
- 记录读取：`GET /space/api/v1/bitable/{appToken}/records?tableID=...&offset=...&limit=...` → `data.records` gzip+base64 解压
- 附件下载：走内部文件域名 `https://internal-api-drive-stream.feishu.cn/space/api/box/stream/download/all/{fileToken}/?extra=<bitablePerm>&mount_point=bitable`；`extra.bitablePerm` 携带 `tableId / rev / attachments[fieldId][recordId]=[该单元格附件 token]` 供服务端校验表格读权限（直接请求租户域名 `/space/api/box/stream/download/all` 会 400）
- 表清单/schema 有 60 秒 TTL 缓存（附件下载会强制取最新 schema 拿最新 `rev`）；记录每次实时拉取；翻页取全后本地筛选/排序/分页
- 记录超过单页（1000 条）时循环分页拉取；拉取不完整会在结果里带 `warning`

## 红线

- 只读客户端：不封装任何新增/修改/删除记录的写接口（附件下载为只读拉取）
- Cookie 只发往链接对应域名及飞书内部文件域名（`internal-api-drive-stream.feishu.cn`），不入库、不打日志
- 只支持多维表格（Bitable），wiki 下的普通文档/思维笔记会明确报错

## License

MIT
