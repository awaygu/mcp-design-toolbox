#!/usr/bin/env node
// index.ts — feishu-mcp 入口（官方 SDK + stdio 传输）
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import * as path from 'node:path';
import {
  checkAuth,
  downloadAttachment,
  fetchAllRecords,
  findTable,
  getAllTables,
  getTableSchema,
  parseFeishuLink,
  resolveApp,
  type Credentials,
  type ParsedLink,
  type ResolvedApp,
} from './feishu-client.js';
import {
  attachmentEntries,
  buildFieldLabels,
  compileViewFilter,
  formatTimestamp,
  matchCondition,
  normalizeValue,
  parseDateToMs,
  resolveField,
  resolveUserFilters,
  sortRows,
  valueToSearchText,
  type RowLike,
} from './records.js';
import type { BaseSchemaInfo, FieldDef, RawRecordSet, TableInfo, TableSchema, ViewDef } from './types.js';

// ─── 凭据：入参 > FEISHU_COOKIE > FEISHU_COOKIE_FILE > ./.mcp-local/feishu.cookie ──

function readCookieFile(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  try {
    return readFileSync(filePath, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

function tryCookie(args: { cookie?: string }): string | undefined {
  return (
    args.cookie ||
    process.env.FEISHU_COOKIE ||
    readCookieFile(process.env.FEISHU_COOKIE_FILE) ||
    readCookieFile(path.join(process.cwd(), '.mcp-local', 'feishu.cookie')) ||
    undefined
  );
}

function credentials(args: { cookie?: string }): Credentials {
  const cookie = tryCookie(args);
  if (!cookie) {
    throw new Error(
      '缺少飞书登录 cookie（四选一）：① 工具入参 cookie；② 环境变量 FEISHU_COOKIE；③ FEISHU_COOKIE_FILE 指向的文件；' +
        '④ 默认读取 ./.mcp-local/feishu.cookie。' +
        '获取：浏览器登录 feishu.cn → F12 → Network → 点任意请求 → 复制 Cookie 头整串。'
    );
  }
  return { cookie };
}

// ─── 链接/上下文解析 ───────────────────────────────────────────

function hostOf(input?: string): string | undefined {
  if (!input) return undefined;
  try {
    const u = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
    return `${u.protocol}//${u.host}`;
  } catch {
    return undefined;
  }
}

function requireLink(args: { url?: string }): ParsedLink {
  const raw = args.url || process.env.FEISHU_URL;
  if (!raw) {
    throw new Error(
      '缺少飞书文档链接：传 url 参数，或设置环境变量 FEISHU_URL（如 https://xxx.feishu.cn/wiki/...?table=tbl...&view=vew...）'
    );
  }
  return parseFeishuLink(raw, hostOf(process.env.FEISHU_URL));
}

interface ResolveBaseContext {
  creds: Credentials;
  link: ParsedLink;
  app: ResolvedApp;
  info: BaseSchemaInfo;
}

async function resolveBase(args: { url?: string; cookie?: string }): Promise<ResolveBaseContext> {
  const creds = credentials(args);
  const link = requireLink(args);
  const app = await resolveApp(link, creds.cookie);
  const info = await getAllTables(app.host, creds.cookie, app.appToken);
  return { creds, link, app, info };
}

function pickTable(ctx: { link: ParsedLink; info: BaseSchemaInfo }, tableArg?: string): TableInfo {
  const tables = ctx.info.tables;
  const available = tables.map((t) => `${t.name}(${t.id})`).join('、') || '(无)';
  if (tableArg && tableArg.trim()) {
    const q = tableArg.trim();
    const byId = tables.find((t) => t.id === q);
    if (byId) return byId;
    const hit = findTable(tables, q);
    if (hit) return hit;
    const lower = q.toLowerCase();
    const fuzzy = tables.filter((t) => t.name.toLowerCase().includes(lower));
    if (fuzzy.length > 1) {
      throw new Error(`表名「${tableArg}」匹配到多个表：${fuzzy.map((t) => `${t.name}(${t.id})`).join('、')}，请用完整表名或表 id`);
    }
    // 允许直接传存在的 table id（即使不在表清单里，例如共享表）
    if (/^tbl[A-Za-z0-9]+$/.test(q)) return { id: q, name: q };
    throw new Error(`找不到表「${tableArg}」。可用表：${available}`);
  }
  if (ctx.link.tableId) {
    const hit = tables.find((t) => t.id === ctx.link.tableId);
    return hit || { id: ctx.link.tableId, name: ctx.link.tableId };
  }
  if (tables.length === 1) return tables[0];
  throw new Error(`未指定表：请传 table 参数（表名或表 id），或在飞书链接中带 ?table=tbl...。可用表：${available}`);
}

function pickView(schema: TableSchema, viewArg?: string): ViewDef | null {
  if (viewArg === undefined) return null;
  const q = viewArg.trim();
  if (!q || /^(all|none|全部)$/i.test(q)) return null;
  const available = schema.views.map((v) => `${v.name}(${v.id})`).join('、') || '(无)';
  const byId = schema.views.find((v) => v.id === q);
  if (byId) return byId;
  const lower = q.toLowerCase();
  const exact = schema.views.find((v) => v.name.toLowerCase() === lower);
  if (exact) return exact;
  const fuzzy = schema.views.filter((v) => v.name.toLowerCase().includes(lower));
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) {
    throw new Error(`视图名「${viewArg}」匹配到多个视图：${fuzzy.map((v) => `${v.name}(${v.id})`).join('、')}，请用完整视图名或视图 id`);
  }
  throw new Error(`找不到视图「${viewArg}」。可用视图：${available}`);
}

function resolveOutputFile(outputPath: string, defaultFileName: string): string {
  const resolved = path.resolve(outputPath);
  if (/\.json$/i.test(resolved)) {
    const dir = path.dirname(resolved);
    mkdirSync(dir, { recursive: true });
    return path.join(dir, sanitizeFileName(path.basename(resolved)));
  }
  mkdirSync(resolved, { recursive: true });
  return path.join(resolved, defaultFileName);
}

function sanitizeFileName(name: string): string {
  return name.replace(/[/\\:*?"<>|]/g, '_');
}

function describeViewConditionValue(field: FieldDef | undefined, value: unknown, timeZone: string): unknown {
  if (value == null) return value;
  if (Array.isArray(value)) {
    if (value.length >= 2 && typeof value[0] === 'string' && /^ExactDate$/i.test(value[0])) {
      return formatTimestamp(value[1], timeZone) ?? value;
    }
    if (field && (field.type === 3 || field.type === 4)) {
      return value.map((id) => field.options.find((o) => o.id === id)?.name ?? id);
    }
    return value;
  }
  if (field && (field.type === 3 || field.type === 4)) {
    return field.options.find((o) => o.id === value)?.name ?? value;
  }
  return value;
}

const fieldFilterValueSchema = z.union([z.string(), z.number(), z.boolean()]);

const filterSchema = z
  .array(
    z.object({
      field: z.string().describe('字段名或字段 ID，如 "字段A" / "字段B"'),
      op: z
        .enum(['eq', 'neq', 'contains', 'not_contains', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'empty', 'not_empty'])
        .optional()
        .describe('操作符，默认 eq。select 字段可传选项名称或选项 id；日期可传 ISO 字符串或时间戳；文本 contains 为子串匹配'),
      value: z
        .union([fieldFilterValueSchema, z.array(fieldFilterValueSchema)])
        .optional()
        .describe('筛选值；empty/not_empty 不需要 value。例如 "选项A"、["值1","值2"]、["2026-11-01"]'),
    })
  )
  .optional()
  .describe('结构化筛选条件数组（AND 关系）。例：[{"field":"字段A","op":"eq","value":"选项A"},{"field":"字段B","op":"eq","value":"值B"}]');

// ─── Server ─────────────────────────────────────────────────────

const server = new McpServer(
  { name: 'feishu-mcp', version: '0.0.1' },
  {
    instructions: [
      '飞书多维表格（Bitable）结构化读取工作流（Cookie 直调 Web 接口，只读）：',
      '1. feishu_check_auth 探活 cookie（401/Login Required/空数据时先调它区分「cookie 过期」与「无权限」）。',
      '2. feishu_list_tables 列出多维表格内的全部数据表（id/name），URL 中带 ?table= 时会标出当前表。',
      '3. feishu_get_table_schema 查看某张表的字段（含选项映射）与视图（含视图筛选/排序/可见字段），不确定字段名/选项名时先调它。',
      '4. feishu_read_records 读取记录（主工具）：把字段值规范化为可读文本——单选/多选转选项名、人员转姓名、日期转表时区时间字符串、附件带 name/token；默认遵循 URL 中的 view（应用视图的筛选与排序、只输出视图可见字段）；' +
        '支持 fields 选列、filter 结构化筛选、search 关键词、updatedSince 按最后修改时间过滤、recordIds 指定记录、offset/limit 分页、outputPath 落盘（大结果防撑爆上下文）。',
      '5. feishu_download_attachment 下载附件到本地：传 feishu_read_records 返回的附件 token，或传 recordId 下载该记录的全部附件；返回本地文件路径，随后可用 Read 等工具查看附件内容。',
      '6. 传 view:"all" 可忽略 URL 视图（读整张表，含视图隐藏字段与未过滤记录）。',
      '7. url 可用环境变量 FEISHU_URL 预置默认文档链接，配置后调用无需重复传 url。',
      '8. 常用筛选：先用 feishu_get_table_schema 确认字段名与选项值，再通过 filter/search/updatedSince 缩小范围。',
    ].join('\n'),
  }
);

// ─── 工具1：cookie 探活 ──────────────────────────────────────────

server.registerTool(
  'feishu_check_auth',
  {
    description:
      '探活飞书 cookie 是否有效。返回 {ok:true, document?} 或 {ok:false, reason, hint}。' +
      '任何飞书工具报登录失效/空数据时先调本工具：传 url 可顺带验证文档是否可访问并返回文档名与表清单；' +
      'reason=cookie_expired → 重新登录飞书复制 Cookie 更新 feishu.cookie；ok=true 但读表报错 → 是该文档/表无权限。',
    inputSchema: {
      url: z.string().optional().describe('飞书文档链接；不传时使用环境变量 FEISHU_URL（都没有则只探活 cookie）'),
      cookie: z.string().optional(),
    },
  },
  async (args) => {
    const cookie = tryCookie(args);
    const rawUrl = args.url || process.env.FEISHU_URL;
    let link: ParsedLink | undefined;
    if (rawUrl) link = parseFeishuLink(rawUrl, hostOf(process.env.FEISHU_URL));
    const result = await checkAuth({ cookie: cookie || '' }, link);
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  }
);

// ─── 工具2：数据表清单 ──────────────────────────────────────────

server.registerTool(
  'feishu_list_tables',
  {
    description:
      '列出飞书多维表格内的全部数据表（id/name）。支持 wiki 链接（自动解析到对应 Bitable）或 /base/ 链接。' +
      'URL 中带 ?table=tbl... 时会标出当前表；读记录前不确定表名时先调它。',
    inputSchema: {
      url: z.string().optional().describe('飞书文档链接；不传时使用环境变量 FEISHU_URL'),
      cookie: z.string().optional(),
    },
  },
  async (args) => {
    const ctx = await resolveBase(args);
    const currentTable = ctx.link.tableId;
    const body = {
      base: { appToken: ctx.app.appToken, name: ctx.info.name || ctx.app.title || ctx.app.appToken },
      ...(currentTable ? { currentTable } : {}),
      tableCount: ctx.info.tables.length,
      tables: ctx.info.tables.map((t) => ({
        id: t.id,
        name: t.name,
        ...(currentTable && t.id === currentTable ? { current: true } : {}),
      })),
    };
    return { content: [{ type: 'text', text: JSON.stringify(body) }] };
  }
);

// ─── 工具3：表结构（字段/选项/视图） ─────────────────────────────

server.registerTool(
  'feishu_get_table_schema',
  {
    description:
      '获取某张飞书数据表的 schema：字段列表（id/name/type/uiType/选项 id↔名称）、视图列表（可见字段顺序、视图筛选条件与排序规则，含选项/日期值的中文释义）。' +
      '不确定字段名、选项名称或视图名称时先调它；table 可传表名或表 id，不传时使用 URL 的 table 参数。',
    inputSchema: {
      url: z.string().optional().describe('飞书文档链接；不传时使用环境变量 FEISHU_URL'),
      table: z.string().optional().describe('表名或表 id（如 "示例表" / "tblExampleTable001"）；不传时使用 URL 中的 ?table='),
      cookie: z.string().optional(),
    },
  },
  async (args) => {
    const ctx = await resolveBase(args);
    const tableInfo = pickTable(ctx, args.table);
    const schema = await getTableSchema(ctx.app.host, ctx.creds.cookie, ctx.app.appToken, tableInfo.id);
    const tableName = tableInfo.name && tableInfo.name !== '(未命名表)' ? tableInfo.name : schema.name;
    const body = {
      base: { appToken: ctx.app.appToken, name: ctx.info.name || ctx.app.title || ctx.app.appToken },
      table: { id: tableInfo.id, name: tableName, recordCount: schema.recordCount, ...(schema.rev !== undefined ? { rev: schema.rev } : {}) },
      timeZone: schema.timeZone,
      fields: schema.fields.map((f) => ({
        id: f.id,
        name: f.name,
        type: f.type,
        ...(f.uiType ? { uiType: f.uiType } : {}),
        ...(f.isPrimary ? { primary: true } : {}),
        ...(f.options.length ? { options: f.options } : {}),
      })),
      views: schema.views.map((v) => ({
        id: v.id,
        name: v.name,
        type: v.type,
        visibleFields: v.visibleFields
          .map((id) => schema.fields.find((f) => f.id === id)?.name ?? id),
        ...(v.filter?.conditions?.length
          ? {
              filter: {
                conjunction: v.filter.conjunction || 'and',
                conditions: v.filter.conditions.map((c) => {
                  const field = schema.fields.find((f) => f.id === c.fieldId);
                  return {
                    field: field?.name ?? c.fieldId,
                    operator: c.operator,
                    ...(c.value !== undefined
                      ? { value: describeViewConditionValue(field, c.value, schema.timeZone), rawValue: c.value }
                      : {}),
                  };
                }),
              },
            }
          : {}),
        ...(v.sort.length
          ? {
              sort: v.sort.map((s) => ({
                field: schema.fields.find((f) => f.id === s.fieldId)?.name ?? s.fieldId,
                desc: s.desc,
              })),
            }
          : {}),
      })),
    };
    return { content: [{ type: 'text', text: JSON.stringify(body) }] };
  }
);

// ─── 工具4：读记录（主工具） ─────────────────────────────────────

interface ReadRow extends RowLike {
  modifiedMs?: number;
}

const DEFAULT_LIMIT = 100;

server.registerTool(
  'feishu_read_records',
  {
    description:
      '读取飞书多维表格记录并规范化为可读行（_recordId + 字段名→值）。' +
      '默认跟随 URL 中的 view（应用该视图的筛选/排序，并只返回视图可见字段；URL 没带 view 时读整个表）。' +
      '值已规范化：单选/多选→选项中文名，人员→姓名数组，日期/创建时间/最后更新时间→表时区 "YYYY-MM-DD HH:mm:ss"，文本→纯文本，附件→[{name,mimeType,size,token}]（token 可传给 feishu_download_attachment 下载到本地查看）。' +
      '支持：fields 只取指定列（名或 id）；filter 结构化筛选（字段/op/value，AND）；search 全文关键词；updatedSince 按记录最后修改时间过滤（ISO 日期或时间戳）；recordIds 只取指定 recordId；view 指定视图名/id，传 "all" 忽略视图读整表；offset/limit 分页（默认 limit=100，limit=0 不限）；outputPath 落盘 JSON 全量结果（只返回路径+摘要）。' +
      '筛选示例：filter=[{field:"字段A",op:"eq",value:"选项A"},{field:"字段B",op:"eq",value:"值B"}]，先读 schema 确认字段名与选项。',
    inputSchema: {
      url: z.string().optional().describe('飞书文档链接；不传时使用环境变量 FEISHU_URL'),
      table: z.string().optional().describe('表名或表 id（如 "示例表" / "tblExampleTable001"）；不传时使用 URL 中的 ?table='),
      view: z
        .string()
        .optional()
        .describe('视图名或视图 id（如 "示例视图" / "vewExampleView001"）；不传时使用 URL 中的 ?view=；传 "all" 忽略视图（读整表，含隐藏字段与未过滤记录）'),
      fields: z
        .array(z.string())
        .optional()
        .describe('只返回这些字段（字段名或字段 id）。不传时：有视图则用视图可见字段，否则返回全部字段'),
      filter: filterSchema,
      search: z.string().optional().describe('关键词全文搜索：对选中/全部字段的规范化文本做不区分大小写包含匹配'),
      updatedSince: z
        .union([z.string(), z.number()])
        .optional()
        .describe('只返回最后修改时间 >= 该时间的记录；支持 ISO 日期/时间字符串（如 "2026-12-01"）或时间戳（秒/毫秒）'),
      recordIds: z.array(z.string()).optional().describe('只取这些 recordId（rec...）的记录，用于精确查看某几条'),
      offset: z.number().optional().describe('分页偏移，默认 0（在筛选+排序之后切片）'),
      limit: z
        .number()
        .optional()
        .describe('最多返回多少条，默认 100；0=不限（慎用，大结果建议用 outputPath 落盘）。传 outputPath 且未传 limit 时默认不限'),
      outputPath: z
        .string()
        .optional()
        .describe('落盘为 JSON 文件：传目录路径写入 <表名>.json；传 .json 结尾的路径则作为完整文件路径。只返回文件路径+摘要，不撑爆上下文'),
      cookie: z.string().optional(),
    },
  },
  async (args) => {
    const ctx = await resolveBase(args);
    const tableInfo = pickTable(ctx, args.table);
    const schema = await getTableSchema(ctx.app.host, ctx.creds.cookie, ctx.app.appToken, tableInfo.id);
    const tableName = tableInfo.name && tableInfo.name !== '(未命名表)' ? tableInfo.name : schema.name;

    // 视图解析：显式 view 入参优先；否则 URL 的 view 仅当仍是同一张表时生效
    let view: ViewDef | null;
    if (args.view !== undefined) {
      view = pickView(schema, args.view);
    } else {
      const urlViewApplies =
        Boolean(ctx.app.viewId) && Boolean(ctx.link.tableId) && ctx.link.tableId === tableInfo.id;
      view = urlViewApplies ? schema.views.find((v) => v.id === ctx.app.viewId) ?? null : null;
    }

    const raw = await fetchAllRecords(ctx.app.host, ctx.creds.cookie, ctx.app.appToken, tableInfo.id);
    const labels = buildFieldLabels(schema);

    let rows: ReadRow[] = Object.entries(raw.recordMap).map(([recordId, cells]) => {
      const rawValues: Record<string, unknown> = {};
      const values: Record<string, unknown> = {};
      for (const f of schema.fields) {
        const cell = cells?.[f.id];
        const rawVal = cell && typeof cell === 'object' && 'value' in cell ? cell.value : cell;
        rawValues[f.id] = rawVal;
        values[f.id] = normalizeValue(f, rawVal, schema.timeZone);
      }
      const recMeta = raw.recordMeta[recordId]?.recMeta;
      const modifiedMs =
        typeof recMeta?.modifiedTime === 'number' ? recMeta.modifiedTime * 1000 : undefined;
      return {
        recordId,
        rawValues,
        values,
        rank: raw.rankMap[recordId],
        ...(modifiedMs !== undefined ? { modifiedMs } : {}),
      };
    });

    const warnings: string[] = [];

    // 1) 视图自身筛选
    if (view?.filter?.conditions?.length) {
      const compiled = compileViewFilter(schema, view.filter);
      warnings.push(...compiled.warnings);
      rows = rows.filter((r) => compiled.predicate(r.rawValues, r.values));
    }

    // 2) 用户结构化筛选
    const userFilters = resolveUserFilters(schema, args.filter);
    for (const cond of userFilters) {
      rows = rows.filter((r) =>
        matchCondition(cond.field, r.rawValues[cond.field.id], r.values[cond.field.id], cond.op, cond.value, schema.timeZone)
      );
    }

    // 3) 关键词搜索（搜索所有字段的规范化文本）
    const search = args.search?.trim();
    if (search) {
      const kw = search.toLowerCase();
      rows = rows.filter((r) =>
        schema.fields.some((f) => valueToSearchText(r.values[f.id]).toLowerCase().includes(kw))
      );
    }

    // 4) 最后修改时间过滤
    if (args.updatedSince !== undefined) {
      const cutoff = parseDateToMs(args.updatedSince);
      if (cutoff === undefined) {
        throw new Error(`无法解析 updatedSince：${String(args.updatedSince)}（支持 ISO 日期/时间字符串或秒/毫秒时间戳）`);
      }
      rows = rows.filter((r) => r.modifiedMs !== undefined && r.modifiedMs >= cutoff);
    }

    // 5) recordIds 精确过滤
    if (args.recordIds?.length) {
      const wanted = new Set(args.recordIds.map((id) => id.trim()).filter(Boolean));
      rows = rows.filter((r) => wanted.has(r.recordId));
    }

    // 6) 排序：视图 sortInfo 优先；否则按表格 rank 顺序兜底
    sortRows(rows, schema, view);

    // 7) 输出字段
    let selectedFields: FieldDef[];
    if (args.fields?.length) {
      const seen = new Set<string>();
      selectedFields = [];
      for (const q of args.fields) {
        const f = resolveField(schema, q);
        if (!seen.has(f.id)) {
          seen.add(f.id);
          selectedFields.push(f);
        }
      }
    } else if (view) {
      const visible = view.visibleFields
        .map((id) => schema.fields.find((f) => f.id === id))
        .filter((f): f is FieldDef => Boolean(f));
      selectedFields = visible.length ? visible : schema.fields;
    } else {
      selectedFields = schema.fields;
    }
    const fieldLabels = selectedFields.map((f) => labels.get(f.id) || f.name);

    const total = rows.length;
    const offset = Math.max(0, Math.floor(args.offset ?? 0));
    const limit =
      args.limit !== undefined ? Math.max(0, Math.floor(args.limit)) : args.outputPath ? 0 : DEFAULT_LIMIT;
    const pageRows = limit === 0 ? rows.slice(offset) : rows.slice(offset, offset + limit);
    const truncated = offset + pageRows.length < total;

    const mapRow = (r: ReadRow): Record<string, unknown> => {
      const out: Record<string, unknown> = { _recordId: r.recordId };
      for (const f of selectedFields) out[labels.get(f.id) || f.name] = r.values[f.id];
      return out;
    };

    const viewMeta = view
      ? {
          id: view.id,
          name: view.name,
          filterApplied: Boolean(view.filter?.conditions?.length),
          sortApplied: view.sort.length > 0,
        }
      : null;
    const baseMeta = {
      appToken: ctx.app.appToken,
      name: ctx.info.name || ctx.app.title || ctx.app.appToken,
    };
    const tableMeta = { id: tableInfo.id, name: tableName, recordCount: raw.total };
    const hint = truncated
      ? `还有 ${total - offset - pageRows.length} 条未返回：用 offset=${offset + pageRows.length} 继续，或加 filter/search 缩小范围；大结果可用 outputPath 落盘`
      : undefined;

    if (args.outputPath) {
      const file = resolveOutputFile(args.outputPath, `${sanitizeFileName(tableName)}.json`);
      const payload = {
        base: baseMeta,
        table: tableMeta,
        view: viewMeta,
        timeZone: schema.timeZone,
        total,
        fields: fieldLabels,
        rows: pageRows.map(mapRow),
      };
      const json = JSON.stringify(payload, null, 2);
      writeFileSync(file, json, 'utf8');
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              file,
              bytes: Buffer.byteLength(json),
              base: baseMeta,
              table: tableMeta,
              view: viewMeta,
              timeZone: schema.timeZone,
              total,
              returned: pageRows.length,
              truncated,
              fields: fieldLabels,
              ...(truncated ? { hint } : { hint: '全量筛选结果已写入文件；需要在上下文中查看时用不带 outputPath 的调用' }),
              ...(warnings.length ? { warnings } : {}),
            }),
          },
        ],
      };
    }

    const body = {
      base: baseMeta,
      table: tableMeta,
      view: viewMeta,
      timeZone: schema.timeZone,
      total,
      offset,
      limit: limit === 0 ? 'all' : limit,
      returned: pageRows.length,
      truncated,
      fields: fieldLabels,
      ...(raw.incomplete ? { warning: `记录读取可能不完整：已获取 ${Object.keys(raw.recordMap).length}/${raw.total} 条` } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(hint ? { hint } : {}),
      rows: pageRows.map(mapRow),
    };
    return { content: [{ type: 'text', text: JSON.stringify(body) }] };
  }
);

// ─── 工具5：下载附件 ─────────────────────────────────────────────

interface AttachmentTarget {
  recordId: string;
  field: FieldDef;
  token: string;
  name: string;
  mimeType?: string;
  size?: number;
  cellTokens: string[];
}

function collectAttachmentTargets(
  raw: RawRecordSet,
  schema: TableSchema,
  args: { token?: string; recordId?: string; field?: string }
): AttachmentTarget[] {
  const tokenFilter = args.token?.trim();
  const recordFilter = args.recordId?.trim();
  if (!tokenFilter && !recordFilter) {
    throw new Error('需要传 token（附件 token，来自 feishu_read_records 的附件项）或 recordId（下载该记录的全部附件）');
  }

  let fieldFilter: FieldDef | undefined;
  if (args.field?.trim()) {
    fieldFilter = resolveField(schema, args.field);
    if (fieldFilter.type !== 17) {
      throw new Error(`字段「${fieldFilter.name}」不是附件字段（type=${fieldFilter.type}）`);
    }
  }
  const fields = fieldFilter ? [fieldFilter] : schema.fields.filter((f) => f.type === 17);
  if (!fields.length) throw new Error('该表没有附件字段');

  const targets: AttachmentTarget[] = [];
  for (const [recordId, cells] of Object.entries(raw.recordMap)) {
    if (recordFilter && recordId !== recordFilter) continue;
    for (const field of fields) {
      const cell = cells?.[field.id];
      const rawVal = cell && typeof cell === 'object' && 'value' in cell ? cell.value : cell;
      const entries = attachmentEntries(rawVal);
      if (!entries.length) continue;
      const cellTokens = entries.map((e) => e.token).filter((t): t is string => Boolean(t));
      for (const e of entries) {
        if (!e.token) continue;
        if (tokenFilter && e.token !== tokenFilter) continue;
        targets.push({
          recordId,
          field,
          token: e.token,
          name: e.name,
          ...(e.mimeType ? { mimeType: e.mimeType } : {}),
          ...(typeof e.size === 'number' ? { size: e.size } : {}),
          cellTokens,
        });
      }
    }
  }
  if (!targets.length) {
    if (tokenFilter) {
      throw new Error(
        `未找到附件 token「${tokenFilter}」${recordFilter ? `（记录 ${recordFilter}）` : ''}。` +
          '请确认记录/表是否正确，或先用 feishu_read_records 读取最新记录获取附件 token'
      );
    }
    throw new Error(`记录 ${recordFilter} 中没有找到附件${fieldFilter ? `（字段「${fieldFilter.name}」）` : ''}`);
  }
  return targets;
}

function uniqueAttachmentPath(dir: string, baseName: string, used: Set<string>, token: string): string {
  const safe = sanitizeFileName(baseName).trim() || token;
  const first = path.join(dir, safe);
  if (!existsSync(first) && !used.has(first.toLowerCase())) {
    used.add(first.toLowerCase());
    return first;
  }
  const ext = path.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  const suffix = token.slice(0, 8);
  let candidate = path.join(dir, `${stem}-${suffix}${ext}`);
  // 同一 token 重下时复用带后缀的文件名（覆盖旧文件），避免无限 -2/-3
  if (existsSync(candidate) && !used.has(candidate.toLowerCase())) {
    used.add(candidate.toLowerCase());
    return candidate;
  }
  if (!existsSync(candidate) && !used.has(candidate.toLowerCase())) {
    used.add(candidate.toLowerCase());
    return candidate;
  }
  let i = 2;
  do {
    candidate = path.join(dir, `${stem}-${suffix}-${i}${ext}`);
    i++;
  } while (existsSync(candidate) || used.has(candidate.toLowerCase()));
  used.add(candidate.toLowerCase());
  return candidate;
}

server.registerTool(
  'feishu_download_attachment',
  {
    description:
      '下载飞书多维表格附件（截图/视频/日志/文件等）到本地并返回文件路径，便于 Agent 用 Read 等工具查看附件内容。' +
      '传 token（来自 feishu_read_records 返回的附件 {name,mimeType,size,token}）下载单个附件；' +
      '或传 recordId（rec...）不传 token 时下载该记录的全部附件；可配合 field 限制只下载某个附件字段。' +
      '默认保存到 ./.mcp-local/feishu-attachments 目录；outputPath 可传目录，单附件时也可直接传完整文件路径（如 D:/tmp/attachment.png）；fileName 可覆盖单附件文件名。' +
      '多个附件重名时会自动用 token 前缀区分。',
    inputSchema: {
      url: z.string().optional().describe('飞书文档链接；不传时使用环境变量 FEISHU_URL'),
      table: z.string().optional().describe('表名或表 id（如 "示例表"）；不传时使用 URL 中的 ?table='),
      token: z.string().optional().describe('附件 token（feishu_read_records 返回的附件项里的 token / attachmentToken）'),
      recordId: z.string().optional().describe('记录 id（rec...）；不传 token 时下载该记录的全部附件'),
      field: z.string().optional().describe('附件字段名或字段 id（如 "附件字段"）；用于限制只下载该字段的附件'),
      outputPath: z
        .string()
        .optional()
        .describe('输出目录（默认 ./.mcp-local/feishu-attachments）；单附件时也可传完整文件路径，如 D:/tmp/attachment.png'),
      fileName: z.string().optional().describe('单附件时的文件名覆盖（不含目录，非法字符自动替换）'),
      cookie: z.string().optional(),
    },
  },
  async (args) => {
    const ctx = await resolveBase(args);
    const tableInfo = pickTable(ctx, args.table);
    // 附件下载的 extra.bitablePerm 需要当前表 rev，强制取最新 schema 避免缓存 rev 过期
    const schema = await getTableSchema(ctx.app.host, ctx.creds.cookie, ctx.app.appToken, tableInfo.id, { fresh: true });
    const tableName = tableInfo.name && tableInfo.name !== '(未命名表)' ? tableInfo.name : schema.name;
    const raw = await fetchAllRecords(ctx.app.host, ctx.creds.cookie, ctx.app.appToken, tableInfo.id);
    const targets = collectAttachmentTargets(raw, schema, args);

    const single = targets.length === 1;
    if (args.fileName && !single) {
      throw new Error(`匹配到 ${targets.length} 个附件，fileName 仅在单附件时可用；多附件请只传 outputPath 目录`);
    }

    const rawOut = args.outputPath?.trim();
    const resolvedOut = rawOut ? path.resolve(rawOut) : undefined;
    const looksLikeFile = Boolean(
      resolvedOut &&
        ((existsSync(resolvedOut) && statSync(resolvedOut).isFile()) ||
          (!existsSync(resolvedOut) && Boolean(path.extname(resolvedOut))))
    );
    if (looksLikeFile && !single) {
      throw new Error(`匹配到 ${targets.length} 个附件，outputPath 需传目录路径，不能传单个文件路径：${args.outputPath}`);
    }
    const explicitFile = looksLikeFile && resolvedOut ? path.join(path.dirname(resolvedOut), sanitizeFileName(path.basename(resolvedOut))) : undefined;
    const outDir = explicitFile ? path.dirname(explicitFile) : resolvedOut || path.join(process.cwd(), '.mcp-local', 'feishu-attachments');
    mkdirSync(outDir, { recursive: true });

    const used = new Set<string>();
    const files: Array<Record<string, unknown>> = [];
    const failed: Array<Record<string, unknown>> = [];
    for (const target of targets) {
      try {
        const dl = await downloadAttachment(ctx.app.host, ctx.creds.cookie, {
          tableId: tableInfo.id,
          ...(schema.rev !== undefined ? { rev: schema.rev } : {}),
          fieldId: target.field.id,
          recordId: target.recordId,
          cellTokens: target.cellTokens,
          token: target.token,
        });
        let file: string;
        if (explicitFile) {
          file = explicitFile;
        } else if (args.fileName) {
          file = path.join(outDir, sanitizeFileName(args.fileName.trim()) || target.token);
        } else {
          file = uniqueAttachmentPath(outDir, target.name || target.token, used, target.token);
        }
        writeFileSync(file, dl.buffer);
        files.push({
          file,
          bytes: dl.buffer.length,
          token: target.token,
          name: target.name,
          mimeType: (dl.contentType ? dl.contentType.split(';')[0] : target.mimeType) || undefined,
          recordId: target.recordId,
          field: target.field.name,
          fieldId: target.field.id,
        });
      } catch (e) {
        if (single) throw e;
        failed.push({
          token: target.token,
          recordId: target.recordId,
          name: target.name,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    const body = {
      base: { appToken: ctx.app.appToken, name: ctx.info.name || ctx.app.title || ctx.app.appToken },
      table: { id: tableInfo.id, name: tableName },
      downloaded: files.length,
      ...(files.length === 1 ? { file: files[0].file } : {}),
      files,
      ...(failed.length ? { failed } : {}),
      hint: '附件已保存到本地：图片/视频可用 Read 等看媒体工具查看，文本/日志可直接 Read；需要进一步处理时把文件路径交给对应工具即可',
    };
    return { content: [{ type: 'text', text: JSON.stringify(body) }] };
  }
);

// ─── 启动 ────────────────────────────────────────────────────────

async function main(): Promise<void> {
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason instanceof Error ? reason.stack ?? reason.message : String(reason));
  });
  // 启动时检查默认 cookie 文件是否存在（仅提示，不阻断）
  const defaultCookiePath = path.join(process.cwd(), '.mcp-local', 'feishu.cookie');
  if (!process.env.FEISHU_COOKIE && !process.env.FEISHU_COOKIE_FILE && !existsSync(defaultCookiePath)) {
    console.error(`[feishu-mcp] 提示：未找到默认 cookie 文件 ${defaultCookiePath}，请配置 FEISHU_COOKIE_FILE / FEISHU_COOKIE 或在工具入参传 cookie`);
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.on('SIGINT', async () => {
    process.exit(0);
  });
  console.error('feishu-mcp 已启动，等待连接…');
}

main().catch((err) => {
  console.error('启动失败:', err?.message || err);
  process.exit(1);
});
