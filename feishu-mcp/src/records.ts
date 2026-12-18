// records.ts — 飞书记录值规范化、筛选、视图筛选/排序、输出整理（纯函数，便于单测）

import type { FieldDef, TableSchema, ViewDef, ViewFilter } from './types.js';

// ─── 字段解析 / 输出标签 ───────────────────────────────────────

export function resolveField(schema: TableSchema, query: string): FieldDef {
  const q = query.trim();
  if (!q) throw new Error('字段名不能为空');
  const byId = schema.fields.find((f) => f.id === q);
  if (byId) return byId;
  const lower = q.toLowerCase();
  const byName = schema.fields.filter((f) => f.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new Error(
      `字段名「${query}」不唯一（存在多个同名字段），请改用字段 ID：${byName.map((f) => `${f.name}(${f.id})`).join('、')}`
    );
  }
  throw new Error(`找不到字段「${query}」。可用字段：${schema.fields.map((f) => f.name).join('、') || '(无)'}`);
}

/** 输出行里的字段 key：同名时追加 (fieldId) 以免覆盖 */
export function buildFieldLabels(schema: TableSchema): Map<string, string> {
  const counts = new Map<string, number>();
  for (const f of schema.fields) counts.set(f.name, (counts.get(f.name) || 0) + 1);
  const labels = new Map<string, string>();
  for (const f of schema.fields) {
    labels.set(f.id, (counts.get(f.name) || 0) > 1 ? `${f.name} (${f.id})` : f.name);
  }
  return labels;
}

// ─── 值规范化 ─────────────────────────────────────────────────

export function isDateField(field: FieldDef): boolean {
  return field.type === 5 || field.type === 1001 || field.type === 1002;
}

export function rawTimestampMs(raw: unknown): number | undefined {
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(n)) return undefined;
  return n > 1e12 ? n : n * 1000;
}

/** 把筛选值/视图日期条件（数字、日期字符串、["ExactDate", ms]）解析为毫秒时间戳 */
export function parseDateToMs(value: unknown): number | undefined {
  if (Array.isArray(value)) {
    if (value.length >= 2 && typeof value[0] === 'string' && /^ExactDate$/i.test(value[0])) {
      return rawTimestampMs(value[1]);
    }
    if (value.length === 1) return parseDateToMs(value[0]);
    return undefined;
  }
  if (typeof value === 'number') return rawTimestampMs(value);
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return undefined;
    if (/^\d+$/.test(s)) return rawTimestampMs(Number(s));
    const t = Date.parse(s);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

export function formatTimestamp(raw: unknown, timeZone: string): string | null {
  const ms = rawTimestampMs(raw);
  if (ms === undefined) return null;
  try {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

function normalizeText(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw === 'string') return raw.length ? raw : null;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  if (Array.isArray(raw)) {
    const s = raw
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const o = item as any;
          if (typeof o.text === 'string') return o.text;
          if (typeof o.name === 'string') return o.name;
          if (typeof o.link === 'string') return o.link;
        }
        return '';
      })
      .join('');
    return s.length ? s : null;
  }
  if (typeof raw === 'object') {
    const o = raw as any;
    if (typeof o.value === 'string') return o.value || null;
    if (typeof o.text === 'string') return o.text || null;
    if (Array.isArray(o.value)) return normalizeText(o.value);
  }
  return String(raw);
}

function optionName(field: FieldDef, id: unknown): string {
  const s = String(id);
  const hit = field.options.find((o) => o.id === s);
  return hit?.name || s;
}

function normalizeSelect(field: FieldDef, raw: unknown, multi: boolean): unknown {
  if (raw == null) return null;
  if (multi) {
    const arr = Array.isArray(raw) ? raw : [raw];
    const names = arr.map((v) => optionName(field, v)).filter((v) => v !== '');
    return names.length ? names : null;
  }
  if (Array.isArray(raw)) {
    if (!raw.length) return null;
    return optionName(field, raw[0]);
  }
  if (typeof raw === 'object') {
    const o = raw as any;
    if (o.value != null) return normalizeSelect(field, o.value, false);
  }
  return optionName(field, raw);
}

export function userEntries(raw: unknown): Array<{ id: string; names: string[] }> {
  let users: unknown[] = [];
  if (Array.isArray(raw)) users = raw;
  else if (raw && typeof raw === 'object' && Array.isArray((raw as any).users)) users = (raw as any).users;
  else if (raw && typeof raw === 'object' && (raw as any).value != null) return userEntries((raw as any).value);
  return users.map((u) => {
    if (typeof u === 'string') return { id: u, names: [u] };
    if (u && typeof u === 'object') {
      const o = u as any;
      const names = [o.name, o.enName, o.en_name, o.display_name].filter((x) => typeof x === 'string' && x);
      const id = String(o.userId ?? o.user_id ?? o.id ?? o.open_id ?? '');
      return { id, names: names.length ? names : id ? [id] : [] };
    }
    return { id: '', names: [String(u)] };
  });
}

function normalizeUsers(raw: unknown): unknown {
  if (raw == null) return null;
  const entries = userEntries(raw);
  const names = entries.map((e) => e.names[0] || e.id).filter(Boolean);
  return names.length ? names : null;
}

export function attachmentEntries(raw: unknown): Array<{ name: string; mimeType?: string; size?: number; token?: string }> {
  const arr = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  return arr
    .filter((x) => x && typeof x === 'object')
    .map((x: any) => {
      const out: { name: string; mimeType?: string; size?: number; token?: string } = {
        name: String(x.name ?? x.file_name ?? 'attachment'),
      };
      if (x.mimeType) out.mimeType = String(x.mimeType);
      if (typeof x.size === 'number') out.size = x.size;
      const token = x.attachmentToken ?? x.file_token ?? x.token ?? x.id;
      if (token) out.token = String(token);
      return out;
    });
}

function normalizeAttachments(raw: unknown): unknown {
  if (raw == null) return null;
  const entries = attachmentEntries(raw);
  return entries.length ? entries : null;
}

function normalizeCheckbox(raw: unknown): boolean | null {
  if (raw == null) return null;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  if (typeof raw === 'string') return raw === 'true' || raw === '1';
  return Boolean(raw);
}

function normalizeGeneric(raw: unknown): unknown {
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    if (raw.every((x) => x && typeof x === 'object' && 'text' in (x as any))) return normalizeText(raw);
    return raw;
  }
  if (typeof raw === 'object') {
    const o = raw as any;
    if (Array.isArray(o.users)) return normalizeUsers(raw);
    if ('value' in o && o.value !== undefined && Object.keys(o).every((k) => ['value', 'type', 'modifiedTime', 'modifiedUser'].includes(k))) {
      return normalizeGeneric(o.value);
    }
  }
  return raw;
}

export function normalizeValue(field: FieldDef, raw: unknown, timeZone = 'Asia/Shanghai'): unknown {
  if (raw === null || raw === undefined) return null;
  switch (field.type) {
    case 1:
      return normalizeText(raw);
    case 2: {
      if (typeof raw === 'number') return raw;
      const n = Number(raw);
      return Number.isFinite(n) ? n : normalizeGeneric(raw);
    }
    case 3:
      return normalizeSelect(field, raw, false);
    case 4:
      return normalizeSelect(field, raw, true);
    case 5:
    case 1001:
    case 1002:
      return formatTimestamp(raw, timeZone) ?? normalizeGeneric(raw);
    case 7:
      return normalizeCheckbox(raw);
    case 11:
      return normalizeUsers(raw);
    case 17:
      return normalizeAttachments(raw);
    default:
      return normalizeGeneric(raw);
  }
}

export function valueToSearchText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(valueToSearchText).join(' ');
  if (typeof v === 'object') {
    const o = v as any;
    const parts = [o.name, o.text, o.mimeType, o.token].filter((x) => x != null).map(String);
    if (parts.length) return parts.join(' ');
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

// ─── 筛选（用户 filter 与视图 filter 共用底层逻辑） ─────────────

export type FilterOp =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'not_contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'empty'
  | 'not_empty';

export interface UserFilterCondition {
  field: string;
  op?: string;
  value?: unknown;
}

export interface ResolvedCondition {
  field: FieldDef;
  op: FilterOp;
  value?: unknown;
}

export const USER_FILTER_OPS: FilterOp[] = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'empty',
  'not_empty',
];

export function resolveUserFilters(schema: TableSchema, filters?: UserFilterCondition[]): ResolvedCondition[] {
  if (!filters?.length) return [];
  return filters.map((c) => {
    const field = resolveField(schema, c.field);
    const op = String(c.op || 'eq').toLowerCase() as FilterOp;
    if (!USER_FILTER_OPS.includes(op)) {
      throw new Error(`不支持的筛选操作符「${c.op}」。可用：${USER_FILTER_OPS.join(' / ')}`);
    }
    if (op !== 'empty' && op !== 'not_empty' && c.value === undefined) {
      throw new Error(`字段「${field.name}」的筛选条件（${op}）缺少 value`);
    }
    return { field, op, value: c.value };
  });
}

export function rawIsEmpty(raw: unknown): boolean {
  if (raw == null) return true;
  if (typeof raw === 'string') return raw.trim() === '';
  if (Array.isArray(raw)) {
    if (raw.length === 0) return true;
    if (raw.every((x) => x && typeof x === 'object' && 'text' in (x as any))) {
      return raw.map((x: any) => String(x.text ?? '')).join('').trim() === '';
    }
    return false;
  }
  if (typeof raw === 'object') {
    const o = raw as any;
    if (Array.isArray(o.users)) return o.users.length === 0;
    if (Array.isArray(o.value)) return rawIsEmpty(o.value);
    if (typeof o.value === 'string') return o.value.trim() === '';
    return Object.keys(o).length === 0;
  }
  return false;
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function rawOptionIds(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string') return [raw];
  if (raw && typeof raw === 'object') {
    const v = (raw as any).value;
    if (v != null) return rawOptionIds(v);
  }
  return [];
}

function matchingOptionIds(field: FieldDef, expected: unknown): string[] {
  const e = String(expected).trim().toLowerCase();
  if (!e) return [];
  return field.options.filter((o) => o.id.toLowerCase() === e || o.name.trim().toLowerCase() === e).map((o) => o.id);
}

function normalizedStrings(field: FieldDef, raw: unknown, timeZone: string): string[] {
  const norm = normalizeValue(field, raw, timeZone);
  if (norm == null) return [];
  if (Array.isArray(norm)) return norm.map((x) => (typeof x === 'object' ? valueToSearchText(x) : String(x)));
  if (typeof norm === 'object') return [valueToSearchText(norm)];
  return [String(norm)];
}

function matchEquals(field: FieldDef, raw: unknown, expected: unknown, timeZone: string): boolean {
  if (expected == null) return rawIsEmpty(raw);
  if (rawIsEmpty(raw)) return false;
  const expStr = String(expected).trim();
  const expLower = expStr.toLowerCase();

  if (field.type === 3 || field.type === 4) {
    const ids = matchingOptionIds(field, expected);
    if (ids.length && rawOptionIds(raw).some((id) => ids.includes(id))) return true;
    // 也允许直接按选项名/id 比较（未命中 option 表时兜底）
    const rawIds = rawOptionIds(raw);
    if (rawIds.some((id) => id.toLowerCase() === expLower)) return true;
    const names = normalizedStrings(field, raw, timeZone).map((s) => s.toLowerCase());
    return names.includes(expLower);
  }
  if (field.type === 11) {
    const entries = userEntries(raw);
    return entries.some(
      (u) => u.id.toLowerCase() === expLower || u.names.some((n) => n.toLowerCase() === expLower)
    );
  }
  if (field.type === 17) {
    const atts = attachmentEntries(raw);
    return atts.some(
      (a) => a.name.toLowerCase() === expLower || (a.token && a.token.toLowerCase() === expLower)
    );
  }
  if (isDateField(field)) {
    const rawMs = rawTimestampMs(raw);
    const expMs = parseDateToMs(expected);
    if (rawMs !== undefined && expMs !== undefined) return rawMs === expMs;
    return normalizedStrings(field, raw, timeZone).some((s) => s.toLowerCase() === expLower);
  }
  if (field.type === 2) {
    const a = Number(raw);
    const b = Number(expected);
    if (Number.isFinite(a) && Number.isFinite(b)) return a === b;
  }
  if (field.type === 7) {
    const b = typeof expected === 'boolean' ? expected : expLower === 'true' || expected === 1 || expLower === '1';
    return Boolean(raw) === b;
  }
  const vals = normalizedStrings(field, raw, timeZone).map((s) => s.toLowerCase());
  return vals.includes(expLower);
}

function matchContains(field: FieldDef, raw: unknown, normalized: unknown, expected: unknown, timeZone: string): boolean {
  if (expected == null) return false;
  if (rawIsEmpty(raw)) return false;
  const expStr = String(expected).trim();
  const expLower = expStr.toLowerCase();

  if (field.type === 3 || field.type === 4) {
    const ids = matchingOptionIds(field, expected);
    if (ids.length && rawOptionIds(raw).some((id) => ids.includes(id))) return true;
    const names = normalizedStrings(field, raw, timeZone).map((s) => s.toLowerCase());
    return names.some((n) => n.includes(expLower));
  }
  if (field.type === 11) {
    const entries = userEntries(raw);
    return entries.some(
      (u) => u.id.toLowerCase() === expLower || u.names.some((n) => n.toLowerCase().includes(expLower))
    );
  }
  if (field.type === 17) {
    return attachmentEntries(raw).some(
      (a) => a.name.toLowerCase().includes(expLower) || (a.token && a.token.toLowerCase() === expLower)
    );
  }
  if (field.type === 2 || isDateField(field)) {
    return normalizedStrings(field, raw, timeZone).some((s) => s.toLowerCase().includes(expLower));
  }
  return valueToSearchText(normalized).toLowerCase().includes(expLower);
}

function matchCompare(field: FieldDef, raw: unknown, value: unknown, op: 'gt' | 'gte' | 'lt' | 'lte', timeZone: string): boolean {
  let a: number | undefined;
  let b: number | undefined;
  if (isDateField(field)) {
    a = rawTimestampMs(raw);
    b = parseDateToMs(value);
  } else if (field.type === 2) {
    const na = Number(raw);
    const nb = Number(value);
    a = Number.isFinite(na) ? na : undefined;
    b = Number.isFinite(nb) ? nb : undefined;
  } else {
    const sa = valueToSearchText(normalizeValue(field, raw, timeZone));
    const sb = String(value);
    if (!sa) return false;
    const cmp = sa.localeCompare(sb, 'zh-Hans-CN');
    return op === 'gt' ? cmp > 0 : op === 'gte' ? cmp >= 0 : op === 'lt' ? cmp < 0 : cmp <= 0;
  }
  if (a === undefined || b === undefined) return false;
  return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
}

export function matchCondition(
  field: FieldDef,
  raw: unknown,
  normalized: unknown,
  op: FilterOp,
  value: unknown,
  timeZone: string
): boolean {
  switch (op) {
    case 'empty':
      return rawIsEmpty(raw);
    case 'not_empty':
      return !rawIsEmpty(raw);
    case 'eq':
      return asList(value).some((v) => matchEquals(field, raw, v, timeZone));
    case 'neq':
      return !asList(value).some((v) => matchEquals(field, raw, v, timeZone));
    case 'in':
      return asList(value).some((v) => matchEquals(field, raw, v, timeZone));
    case 'not_in':
      return !asList(value).some((v) => matchEquals(field, raw, v, timeZone));
    case 'contains':
      return asList(value).some((v) => matchContains(field, raw, normalized, v, timeZone));
    case 'not_contains':
      return !asList(value).some((v) => matchContains(field, raw, normalized, v, timeZone));
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return matchCompare(field, raw, value, op, timeZone);
    default:
      return false;
  }
}

const VIEW_OP_MAP: Record<string, FilterOp> = {
  is: 'eq',
  isnot: 'neq',
  contains: 'contains',
  doesnotcontain: 'not_contains',
  notcontains: 'not_contains',
  isgreater: 'gt',
  isgreaterequal: 'gte',
  isless: 'lt',
  islessequal: 'lte',
  isempty: 'empty',
  isnotempty: 'not_empty',
  isanyof: 'in',
  isnoneof: 'not_in',
};

export interface CompiledViewFilter {
  predicate: (rawValues: Record<string, unknown>, values: Record<string, unknown>) => boolean;
  warnings: string[];
}

export function compileViewFilter(schema: TableSchema, filter: ViewFilter | null | undefined): CompiledViewFilter {
  const warnings: string[] = [];
  const conditions = filter?.conditions;
  if (!Array.isArray(conditions) || conditions.length === 0) {
    return { predicate: () => true, warnings };
  }
  const predicates: Array<(raw: Record<string, unknown>, norm: Record<string, unknown>) => boolean> = [];
  for (const c of conditions) {
    const field = schema.fields.find((f) => f.id === c.fieldId);
    if (!field) {
      warnings.push(`视图筛选条件引用了未知字段 ${c.fieldId}，已忽略`);
      continue;
    }
    const op = VIEW_OP_MAP[String(c.operator || '').toLowerCase()];
    if (!op) {
      warnings.push(`视图筛选条件运算符「${c.operator}」（字段「${field.name}」）暂不支持，已忽略该条件`);
      continue;
    }
    if (op !== 'empty' && op !== 'not_empty' && c.value === undefined) {
      warnings.push(`视图筛选条件缺少值（字段「${field.name}」/ ${c.operator}），已忽略`);
      continue;
    }
    const expected = c.value;
    predicates.push((raw, norm) =>
      matchCondition(field, raw[field.id], norm[field.id], op, expected, schema.timeZone)
    );
  }
  const isOr = String(filter?.conjunction || 'and').toLowerCase() === 'or';
  return {
    predicate: (raw, norm) => {
      if (!predicates.length) return true;
      return isOr ? predicates.some((p) => p(raw, norm)) : predicates.every((p) => p(raw, norm));
    },
    warnings,
  };
}

// ─── 排序 ─────────────────────────────────────────────────────

export interface RowLike {
  recordId: string;
  rawValues: Record<string, unknown>;
  values: Record<string, unknown>;
  rank?: string;
}

function optionSortKey(field: FieldDef, raw: unknown): number | undefined {
  const ids = rawOptionIds(raw);
  const indexes = ids
    .map((id) => field.options.findIndex((o) => o.id === id))
    .filter((i) => i >= 0);
  if (!indexes.length) return undefined;
  return Math.min(...indexes);
}

function compareFieldValues(field: FieldDef, aRaw: unknown, aNorm: unknown, bRaw: unknown, bNorm: unknown): number {
  const aEmpty = rawIsEmpty(aRaw);
  const bEmpty = rawIsEmpty(bRaw);
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1; // 空值始终靠后
  if (bEmpty) return -1;

  if (field.type === 3 || field.type === 4) {
    const ia = optionSortKey(field, aRaw);
    const ib = optionSortKey(field, bRaw);
    if (ia !== undefined && ib !== undefined && ia !== ib) return ia - ib;
    if (ia !== undefined && ib === undefined) return -1;
    if (ia === undefined && ib !== undefined) return 1;
  }
  if (isDateField(field) || field.type === 2) {
    const na = isDateField(field) ? rawTimestampMs(aRaw) : Number(aRaw);
    const nb = isDateField(field) ? rawTimestampMs(bRaw) : Number(bRaw);
    if (na !== undefined && nb !== undefined && Number.isFinite(na) && Number.isFinite(nb) && na !== nb) {
      return na - nb;
    }
  }
  if (field.type === 7) {
    const ba = aNorm ? 1 : 0;
    const bb = bNorm ? 1 : 0;
    if (ba !== bb) return ba - bb;
  }
  const sa = valueToSearchText(aNorm);
  const sb = valueToSearchText(bNorm);
  return sa.localeCompare(sb, 'zh-Hans-CN');
}

export function defaultRankCompare(a: RowLike, b: RowLike): number {
  const ra = a.rank;
  const rb = b.rank;
  if (ra && rb && ra !== rb) return ra < rb ? -1 : 1;
  if (ra && !rb) return -1;
  if (!ra && rb) return 1;
  return a.recordId.localeCompare(b.recordId);
}

export function sortRows(rows: RowLike[], schema: TableSchema, view?: ViewDef | null): void {
  const criteria = (view?.sort || [])
    .map((s) => ({ field: schema.fields.find((f) => f.id === s.fieldId), desc: s.desc }))
    .filter((c): c is { field: FieldDef; desc: boolean } => Boolean(c.field));

  rows.sort((a, b) => {
    for (const { field, desc } of criteria) {
      let c = compareFieldValues(
        field,
        a.rawValues[field.id],
        a.values[field.id],
        b.rawValues[field.id],
        b.values[field.id]
      );
      // 空值靠后不受 desc 影响
      const aEmpty = rawIsEmpty(a.rawValues[field.id]);
      const bEmpty = rawIsEmpty(b.rawValues[field.id]);
      if (!aEmpty && !bEmpty && desc) c = -c;
      if (c !== 0) return c;
    }
    return defaultRankCompare(a, b);
  });
}
