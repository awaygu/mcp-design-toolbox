// types.ts — 飞书多维表格（Bitable）只读客户端与数据规范化的共享类型

export interface FieldOption {
  id: string;
  name: string;
}

export interface FieldDef {
  id: string;
  name: string;
  /** 飞书字段类型：1 文本 / 2 数字 / 3 单选 / 4 多选 / 5 日期 / 7 复选框 / 11 人员 / 17 附件 / 1001 创建时间 / 1002 最后更新时间 ... */
  type: number;
  uiType?: string;
  isPrimary?: boolean;
  options: FieldOption[];
}

export interface ViewFilterCondition {
  conditionId?: string;
  fieldId: string;
  fieldType?: number;
  operator: string;
  value?: unknown[];
}

export interface ViewFilter {
  conjunction?: 'and' | 'or' | string;
  conditions?: ViewFilterCondition[];
}

export interface ViewSort {
  fieldId: string;
  desc: boolean;
}

export interface ViewDef {
  id: string;
  name: string;
  type: number;
  /** 视图列顺序里未隐藏的字段 id */
  visibleFields: string[];
  /** 视图列顺序里的全部字段 id（含隐藏） */
  allFields: string[];
  filter: ViewFilter | null;
  sort: ViewSort[];
}

export interface TableSchema {
  id: string;
  name: string;
  recordCount: number;
  rev?: number;
  timeZone: string;
  fields: FieldDef[];
  views: ViewDef[];
}

export interface TableInfo {
  id: string;
  name: string;
}

export interface BaseSchemaInfo {
  appToken: string;
  name: string;
  tables: TableInfo[];
}

/** GET /space/api/v1/bitable/{app}/records 单页解码后的结构（仅保留用到的字段） */
export interface RawRecordSet {
  recordMap: Record<string, Record<string, RawCell>>;
  recordMeta: Record<string, { recMeta?: { createdTime?: number; modifiedTime?: number; [k: string]: unknown } }>;
  rankMap: Record<string, string>;
  total: number;
  incomplete?: boolean;
}

export interface RawCell {
  value?: unknown;
  modifiedTime?: number;
  modifiedUser?: string;
}
