// feishu-client.ts — 飞书多维表格（Bitable）Web API 只读客户端（Cookie 直调）
// 接口来自飞书网页端（base SPA）实际调用的只读端点：
//   - wiki 节点解析：GET /space/api/wiki/v2/tree/get_node/?wiki_token=...
//   - 表清单/schema：GET /space/api/bitable/{app}/client_vars、/space/api/v1/bitable/{app}/clientvars?tableID=...
//   - 记录读取：GET /space/api/v1/bitable/{app}/records?tableID=...&offset=...&limit=...
// 不封装任何写接口（新增/修改/删除记录等）。

import zlib from 'node:zlib';
import type { BaseSchemaInfo, FieldDef, RawRecordSet, TableInfo, TableSchema, ViewDef } from './types.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const REQUEST_TIMEOUT_MS = 30_000;
const CACHE_TTL_MS = 60_000;
const RECORD_PAGE_SIZE = 1000;

export class FeishuError extends Error {
  code?: number;
  status?: number;
  auth: boolean;
  constructor(message: string, opts: { code?: number; status?: number; auth?: boolean } = {}) {
    super(message);
    this.name = 'FeishuError';
    this.code = opts.code;
    this.status = opts.status;
    this.auth = opts.auth ?? false;
  }
}

export interface Credentials {
  cookie: string;
}

export interface ParsedLink {
  host: string;
  kind: 'wiki' | 'base';
  /** wiki 节点 token 或 base app token */
  token: string;
  tableId?: string;
  viewId?: string;
  raw: string;
}

export interface ResolvedApp {
  host: string;
  appToken: string;
  wikiToken?: string;
  title?: string;
  tableId?: string;
  viewId?: string;
}

// ─── URL 解析 ───────────────────────────────────────────────────

function looksLikeToken(s: string): boolean {
  return /^[A-Za-z0-9]{10,}$/.test(s);
}


/**
 * 解析飞书链接：支持
 * - https://{tenant}.feishu.cn/wiki/{wikiToken}?table=tbl...&view=vew...
 * - https://{tenant}.feishu.cn/base/{appToken}?table=tbl...&view=vew...
 * - 纯 base app token（需配合 defaultHost，通常来自 FEISHU_URL 的域名）
 */
export function parseFeishuLink(input: string, defaultHost?: string): ParsedLink {
  const raw = input.trim();
  if (!raw) throw new Error('缺少飞书文档链接（可传 url 或设置环境变量 FEISHU_URL）');

  // 补全无协议链接
  let candidate = raw;
  if (!/^https?:\/\//i.test(candidate) && /^[^/\s]+\.[^/\s]+\//.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  if (/^https?:\/\//i.test(candidate)) {
    let u: URL;
    try {
      u = new URL(candidate);
    } catch {
      throw new Error(`飞书链接格式不正确：${raw.slice(0, 120)}`);
    }
    const host = `${u.protocol}//${u.host}`;
    const wikiMatch = u.pathname.match(/\/wiki\/([A-Za-z0-9]+)/);
    const baseMatch = u.pathname.match(/\/(?:base|bitable)\/([A-Za-z0-9]+)/);
    const token = wikiMatch?.[1] || baseMatch?.[1];
    if (!token) {
      throw new Error(
        `无法从链接中识别飞书多维表格：${raw.slice(0, 140)}。` +
          '支持 /wiki/{token}?table=... 或 /base/{token}?table=... 形式的链接。'
      );
    }
    const kind: ParsedLink['kind'] = wikiMatch ? 'wiki' : 'base';
    const tableId = u.searchParams.get('table') || u.searchParams.get('tableId') || undefined;
    const viewId = u.searchParams.get('view') || u.searchParams.get('viewId') || undefined;
    return { host, kind, token, ...(tableId ? { tableId } : {}), ...(viewId ? { viewId } : {}), raw };
  }

  // 纯 app token
  if (looksLikeToken(raw)) {
    if (!defaultHost) {
      throw new Error('传入纯 token 时缺少域名信息：请传完整飞书链接，或设置 FEISHU_URL 提供默认域名');
    }
    const host = defaultHost.replace(/\/+$/, '');
    return { host, kind: 'base', token: raw, raw };
  }
  throw new Error(`无法识别飞书链接/token：${raw.slice(0, 120)}`);
}

// ─── HTTP 基础 ─────────────────────────────────────────────────

function baseHeaders(cookie: string, host: string): Record<string, string> {
  return {
    Cookie: cookie,
    Accept: 'application/json, text/plain, */*',
    'User-Agent': USER_AGENT,
    Referer: `${host}/`,
    'X-Requested-With': 'XMLHttpRequest',
  };
}

const AUTH_HINT =
  '飞书登录态失效：cookie 已过期或未登录。请重新登录飞书 → F12 → Network → 复制任意请求的 Cookie 头，' +
  '更新 FEISHU_COOKIE 或 FEISHU_COOKIE_FILE 指向的文件。';

async function requestJson<T>(host: string, cookie: string, path: string, init?: RequestInit): Promise<T> {
  const url = `${host}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { ...baseHeaders(cookie, host), ...(init?.headers as Record<string, string> | undefined) },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    throw new FeishuError(`请求飞书失败（${path.slice(0, 120)}）：${(e as Error).message}`);
  }

  const loc = res.headers.get('location') || '';
  if (res.status >= 300 && res.status < 400) {
    if (/login|passport/i.test(loc)) throw new FeishuError(AUTH_HINT, { auth: true, status: res.status });
    throw new FeishuError(`飞书接口发生重定向（HTTP ${res.status}）：${loc.slice(0, 160)}`, { status: res.status });
  }

  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new FeishuError(`${AUTH_HINT}（HTTP ${res.status}）`, { auth: true, status: res.status });
    }
    throw new FeishuError(`飞书 API HTTP ${res.status}：${text.slice(0, 200)}`, { status: res.status });
  }

  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    throw new FeishuError(`飞书 API 返回非 JSON（${path.slice(0, 100)}）：${text.slice(0, 150)}`);
  }
  if (j && typeof j.code === 'number' && j.code !== 0) {
    const msg = String(j.msg ?? j.message ?? '');
    if (j.code === 5 || /login required/i.test(msg)) {
      throw new FeishuError(AUTH_HINT, { auth: true, code: j.code });
    }
    throw new FeishuError(`飞书 API 错误（code ${j.code}）：${msg || JSON.stringify(j).slice(0, 200)}`, { code: j.code });
  }
  return j as T;
}

export function decodeGzBase64<T>(b64: string): T {
  try {
    const raw = zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');
    return JSON.parse(raw) as T;
  } catch (e) {
    throw new FeishuError(`飞书返回的 gzip 数据解析失败：${(e as Error).message}`);
  }
}

// ─── 缓存 ─────────────────────────────────────────────────────

const wikiCache = new Map<string, { at: number; value: { appToken: string; title?: string } }>();
const tablesCache = new Map<string, { at: number; value: BaseSchemaInfo }>();
const schemaCache = new Map<string, { at: number; value: TableSchema }>();

function cacheGet<T>(map: Map<string, { at: number; value: T }>, key: string): T | undefined {
  const hit = map.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  return undefined;
}

function cacheSet<T>(map: Map<string, { at: number; value: T }>, key: string, value: T): void {
  map.set(key, { at: Date.now(), value });
}

// ─── wiki / app 解析 ──────────────────────────────────────────

const WIKI_OBJ_TYPE_NAMES: Record<number, string> = {
  3: '文档',
  8: '多维表格',
  22: '思维笔记',
  23: '文件夹/目录',
};

export async function resolveApp(link: ParsedLink, cookie: string): Promise<ResolvedApp> {
  if (link.kind === 'base') {
    return {
      host: link.host,
      appToken: link.token,
      ...(link.tableId ? { tableId: link.tableId } : {}),
      ...(link.viewId ? { viewId: link.viewId } : {}),
    };
  }

  const key = `${link.host}|${link.token}`;
  let hit = cacheGet(wikiCache, key);
  if (!hit) {
    const j = await requestJson<any>(
      link.host,
      cookie,
      `/space/api/wiki/v2/tree/get_node/?wiki_token=${encodeURIComponent(link.token)}`
    );
    const d = j.data || {};
    if (!d.obj_token) throw new FeishuError(`无法解析 wiki 节点 ${link.token}：未返回 obj_token（可能无权限或节点不存在）`);
    if (d.obj_type !== 8) {
      const typeName = WIKI_OBJ_TYPE_NAMES[d.obj_type] || `obj_type=${d.obj_type}`;
      throw new FeishuError(`该 wiki 页面是「${typeName}」，不是多维表格（Bitable），当前 feishu-mcp 只支持多维表格`);
    }
    hit = { appToken: String(d.obj_token), ...(d.title ? { title: String(d.title) } : {}) };
    cacheSet(wikiCache, key, hit);
  }
  return {
    host: link.host,
    appToken: hit.appToken,
    wikiToken: link.token,
    ...(hit.title ? { title: hit.title } : {}),
    ...(link.tableId ? { tableId: link.tableId } : {}),
    ...(link.viewId ? { viewId: link.viewId } : {}),
  };
}

// ─── 表清单 / 表 schema ───────────────────────────────────────

export async function getAllTables(host: string, cookie: string, appToken: string): Promise<BaseSchemaInfo> {
  const key = `${host}|${appToken}`;
  const cached = cacheGet(tablesCache, key);
  if (cached) return cached;

  const j = await requestJson<any>(host, cookie, `/space/api/bitable/${encodeURIComponent(appToken)}/client_vars`);
  const gz = j.data?.gzipSchema;
  if (!gz) throw new FeishuError('飞书未返回多维表格 schema（gzipSchema 为空，可能无权限）');
  const schema = decodeGzBase64<any>(gz);
  const base = schema?.base || {};
  const tableMap: Record<string, { id?: string; name?: string }> = base.tableMap || {};
  const tableInfos: Record<string, { id?: string; name?: string }> = base.tableInfos || {};
  const ids: string[] = Array.isArray(base.tables) && base.tables.length ? base.tables : Object.keys(tableMap);
  const seen = new Set<string>();
  const allTables: TableInfo[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const name = tableMap[id]?.name ?? tableInfos[id]?.name ?? '';
    allTables.push({ id, name });
  }
  // 兜底：tableMap 里还有 base.tables 未列出的表
  for (const id of Object.keys(tableMap)) {
    if (seen.has(id)) continue;
    seen.add(id);
    const name = tableMap[id]?.name ?? tableInfos[id]?.name ?? '';
    allTables.push({ id, name });
  }
  // 过滤掉无权限/已删除导致的无名表；若全都没名字则保留原样
  const named = allTables.filter((t) => t.name);
  const tables: TableInfo[] = (named.length ? named : allTables).map((t) => ({
    id: t.id,
    name: t.name || '(未命名表)',
  }));

  const info: BaseSchemaInfo = {
    appToken,
    name: String(base.name || ''),
    tables,
  };
  cacheSet(tablesCache, key, info);
  return info;
}

export function findTable(tables: TableInfo[], query?: string): TableInfo | undefined {
  if (!query) return undefined;
  const q = query.trim();
  const byId = tables.find((t) => t.id === q);
  if (byId) return byId;
  const lower = q.toLowerCase();
  const exact = tables.find((t) => t.name.toLowerCase() === lower);
  if (exact) return exact;
  const fuzzy = tables.filter((t) => t.name.toLowerCase().includes(lower));
  if (fuzzy.length === 1) return fuzzy[0];
  return undefined;
}

export async function getTableSchema(
  host: string,
  cookie: string,
  appToken: string,
  tableId: string,
  opts?: { fresh?: boolean }
): Promise<TableSchema> {
  const key = `${host}|${appToken}|${tableId}`;
  if (!opts?.fresh) {
    const cached = cacheGet(schemaCache, key);
    if (cached) return cached;
  }

  const j = await requestJson<any>(
    host,
    cookie,
    `/space/api/v1/bitable/${encodeURIComponent(appToken)}/clientvars?tableID=${encodeURIComponent(tableId)}`
  );
  const gz = j.data?.table;
  if (!gz) throw new FeishuError(`获取表 ${tableId} 的 schema 失败（未返回 table 数据）`);
  const raw = decodeGzBase64<any>(gz);
  const meta = raw.meta || {};
  const rawFieldMap: Record<string, any> = raw.fieldMap || {};
  const fieldIdsInOrder = Object.keys(rawFieldMap);
  const cascadeProxyMap: Record<string, any> = raw.cascadeProxyFieldMap || {};
  const fields: FieldDef[] = fieldIdsInOrder.map((fid) => {
    const f = rawFieldMap[fid] || {};
    // 普通选项字段的选项在 field.property.options；
    // 「关联字段动态选项」(optionsRule) 的选项在 cascadeProxyFieldMap[fieldId].property.options
    const rawOptions = Array.isArray(f.property?.options) && f.property.options.length
      ? f.property.options
      : cascadeProxyMap[fid]?.property?.options || [];
    const options = Array.isArray(rawOptions)
      ? rawOptions.map((o: any) => ({ id: String(o.id ?? ''), name: String(o.name ?? o.id ?? '') }))
      : [];
    return {
      id: String(f.id ?? fid),
      name: String(f.name ?? fid),
      type: Number(f.type ?? 0),
      ...(f.fieldUIType ? { uiType: String(f.fieldUIType) } : {}),
      ...(f.isPrimary ? { isPrimary: true } : {}),
      options,
    };
  });

  const rawViewMap: Record<string, any> = raw.viewMap || {};
  const viewIds: string[] = Array.isArray(raw.views) && raw.views.length ? raw.views : Object.keys(rawViewMap);
  const views: ViewDef[] = viewIds
    .map((vid) => rawViewMap[vid])
    .filter(Boolean)
    .map((v: any) => {
      const prop = v.property || {};
      const allFields: string[] = Array.isArray(prop.fields) && prop.fields.length ? prop.fields : fieldIdsInOrder;
      const colInfos: Record<string, { hidden?: boolean }> = prop.colInfos || {};
      const visibleFields = allFields.filter((fid) => !colInfos[fid]?.hidden);
      const filter = prop.filterInfo && Array.isArray(prop.filterInfo.conditions) ? prop.filterInfo : null;
      const sort = Array.isArray(prop.sortInfo)
        ? prop.sortInfo
            .filter((s: any) => s && s.fieldId)
            .map((s: any) => ({ fieldId: String(s.fieldId), desc: Boolean(s.desc) }))
        : [];
      return {
        id: String(v.id),
        name: String(v.name ?? v.id),
        type: Number(v.type ?? 1),
        visibleFields,
        allFields,
        filter,
        sort,
      };
    });

  const schema: TableSchema = {
    id: String(meta.id ?? tableId),
    name: String(raw.name ?? meta.name ?? tableId),
    recordCount: Number(meta.recordsNum ?? 0),
    ...(typeof meta.rev === 'number' ? { rev: meta.rev } : {}),
    timeZone: String(j.data?.timeZone || 'Asia/Shanghai'),
    fields,
    views,
  };
  cacheSet(schemaCache, key, schema);
  return schema;
}

// ─── 记录读取 ─────────────────────────────────────────────────

export async function fetchAllRecords(
  host: string,
  cookie: string,
  appToken: string,
  tableId: string
): Promise<RawRecordSet> {
  const out: RawRecordSet = {
    recordMap: {},
    recordMeta: {},
    rankMap: {},
    total: 0,
  };
  const unique = new Set<string>();
  let offset = 0;
  let total: number | undefined;
  let pages = 0;

  while (pages < 100) {
    const params = new URLSearchParams({
      tableID: tableId,
      offset: String(offset),
      limit: String(RECORD_PAGE_SIZE),
    });
    const j = await requestJson<any>(
      host,
      cookie,
      `/space/api/v1/bitable/${encodeURIComponent(appToken)}/records?${params.toString()}`
    );
    const gz = j.data?.records;
    if (!gz) break;
    const page = decodeGzBase64<any>(gz);
    const ids = Object.keys(page.recordMap || {});
    if (typeof page.tableRecordNum === 'number') total = page.tableRecordNum;
    if (ids.length === 0) break;

    for (const id of ids) {
      if (!unique.has(id)) {
        unique.add(id);
        out.recordMap[id] = page.recordMap[id];
      }
    }
    if (page.recordMeta) Object.assign(out.recordMeta, page.recordMeta);
    if (page.rankInfo?.rankMap) Object.assign(out.rankMap, page.rankInfo.rankMap);

    offset += ids.length;
    pages++;
    if (total !== undefined && unique.size >= total) break;
    if (ids.length < RECORD_PAGE_SIZE) break;
  }

  out.total = total ?? unique.size;
  out.incomplete = unique.size < out.total;
  return out;
}

// ─── 附件下载 ─────────────────────────────────────────────────
// 飞书网页端下载多维表格附件走内部文件域名 internal-api-drive-stream.feishu.cn：
//   GET /space/api/box/stream/download/all/{fileToken}/?extra=<bitablePerm>&mount_point=bitable
// extra.bitablePerm 里带 tableId / rev / attachments[fieldId][recordId]=[该单元格内全部附件 token]，
// 服务端据此校验表格读权限（实测租户域名 /space/api/box/stream/download/all 会直接 400）。

export interface AttachmentDownloadResult {
  buffer: Buffer;
  contentType?: string;
  contentDisposition?: string;
}

export function driveStreamHost(host: string): string {
  try {
    const hn = new URL(host).hostname.toLowerCase();
    if (hn.endsWith('larksuite.com')) return 'https://internal-api-drive-stream.larksuite.com';
  } catch {
    // ignore
  }
  return 'https://internal-api-drive-stream.feishu.cn';
}

export function buildAttachmentDownloadUrl(opts: {
  host: string;
  tableId: string;
  rev?: number;
  fieldId: string;
  recordId: string;
  cellTokens: string[];
  token: string;
}): string {
  const base = driveStreamHost(opts.host);
  const extra = JSON.stringify({
    bitablePerm: {
      tableId: opts.tableId,
      ...(opts.rev !== undefined ? { rev: opts.rev } : {}),
      attachments: {
        [opts.fieldId]: {
          [opts.recordId]: opts.cellTokens,
        },
      },
    },
  });
  const params = new URLSearchParams({ extra, mount_point: 'bitable' });
  return `${base}/space/api/box/stream/download/all/${encodeURIComponent(opts.token)}/?${params.toString()}`;
}

export async function downloadAttachment(
  host: string,
  cookie: string,
  opts: {
    tableId: string;
    rev?: number;
    fieldId: string;
    recordId: string;
    cellTokens: string[];
    token: string;
  }
): Promise<AttachmentDownloadResult> {
  const url = buildAttachmentDownloadUrl({ host, ...opts });
  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        Cookie: cookie,
        Accept: '*/*',
        'User-Agent': USER_AGENT,
        Referer: `${host}/`,
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    throw new FeishuError(`下载附件请求失败：${(e as Error).message}`);
  }

  const loc = res.headers.get('location') || '';
  if (res.status >= 300 && res.status < 400) {
    if (/login|passport/i.test(loc)) throw new FeishuError(AUTH_HINT, { auth: true, status: res.status });
    throw new FeishuError(`下载附件发生重定向（HTTP ${res.status}）：${loc.slice(0, 160)}`, { status: res.status });
  }
  const contentType = res.headers.get('content-type') || undefined;
  const contentDisposition = res.headers.get('content-disposition') || undefined;

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    if (res.status === 401 || res.status === 403 || /login required/i.test(text)) {
      throw new FeishuError(`${AUTH_HINT}（HTTP ${res.status}）`, { auth: true, status: res.status });
    }
    throw new FeishuError(`下载附件失败（HTTP ${res.status}）：${text.slice(0, 200) || '无响应内容'}`, { status: res.status });
  }

  if (contentType && /application\/json/i.test(contentType)) {
    const text = await res.text();
    let j: any;
    try {
      j = JSON.parse(text);
    } catch {
      throw new FeishuError(`下载附件返回异常 JSON：${text.slice(0, 200)}`);
    }
    if (j?.code === 5) throw new FeishuError(AUTH_HINT, { auth: true, code: 5 });
    throw new FeishuError(`下载附件失败（code ${j?.code ?? '?'}）：${j?.msg ?? j?.message ?? text.slice(0, 150)}`, {
      code: j?.code,
    });
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  return {
    buffer,
    ...(contentType ? { contentType } : {}),
    ...(contentDisposition ? { contentDisposition } : {}),
  };
}

// ─── 探活 ─────────────────────────────────────────────────────

export interface AuthCheckResult {
  ok: boolean;
  reason?: string;
  hint?: string;
  document?: {
    host: string;
    appToken: string;
    title?: string;
    tableId?: string;
    viewId?: string;
    baseName?: string;
    tables?: TableInfo[];
  };
}

export async function checkAuth(
  creds: Credentials,
  link?: ParsedLink
): Promise<AuthCheckResult> {
  if (!creds.cookie) {
    return {
      ok: false,
      reason: 'no_cookie',
      hint:
        '未配置飞书 cookie。浏览器登录 feishu.cn → F12 → Network → 复制任意请求的 Cookie 头，' +
        '写入 .mcp-local/feishu.cookie（或设置 FEISHU_COOKIE / FEISHU_COOKIE_FILE）。',
    };
  }
  if (!link) {
    // 无链接时用一个轻量接口探活
    try {
      const host = 'https://my.feishu.cn';
      await requestJson<any>(host, creds.cookie, '/space/api/user/profile');
      return { ok: true };
    } catch (e) {
      return authErrorResult(e);
    }
  }
  try {
    const app = await resolveApp(link, creds.cookie);
    let baseName: string | undefined;
    let tables: TableInfo[] | undefined;
    try {
      const info = await getAllTables(app.host, creds.cookie, app.appToken);
      baseName = info.name || undefined;
      tables = info.tables;
    } catch {
      // 探活 wiki 节点成功但读不到 base schema：可能是表权限问题，保留 ok:true 并只返回标题
    }
    return {
      ok: true,
      document: {
        host: app.host,
        appToken: app.appToken,
        ...(app.title ? { title: app.title } : {}),
        ...(app.tableId ? { tableId: app.tableId } : {}),
        ...(app.viewId ? { viewId: app.viewId } : {}),
        ...(baseName ? { baseName } : {}),
        ...(tables ? { tables } : {}),
      },
    };
  } catch (e) {
    return authErrorResult(e);
  }
}

function authErrorResult(e: unknown): AuthCheckResult {
  if (e instanceof FeishuError) {
    if (e.auth) return { ok: false, reason: 'cookie_expired', hint: e.message };
    return { ok: false, reason: 'error', hint: e.message };
  }
  return { ok: false, reason: 'error', hint: e instanceof Error ? e.message : String(e) };
}
