// records.test.ts — 规范化 / 筛选 / 视图筛选 / 排序 单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFieldLabels,
  compileViewFilter,
  matchCondition,
  normalizeValue,
  parseDateToMs,
  resolveField,
  resolveUserFilters,
  sortRows,
  type RowLike,
} from './records.js';
import type { FieldDef, TableSchema } from './types.js';

const statusField: FieldDef = {
  id: 'fldStatus',
  name: '单选字段',
  type: 3,
  options: [
    { id: 'optOpen', name: '选项A' },
    { id: 'optDoing', name: '选项B' },
    { id: 'optClosed', name: '选项C' },
  ],
};
const priorityField: FieldDef = {
  id: 'fldPriority',
  name: '排序字段',
  type: 3,
  options: [
    { id: 'opt1', name: '值1' },
    { id: 'opt2', name: '值2' },
    { id: 'opt3', name: '值3' },
  ],
};
const assigneeField: FieldDef = {
  id: 'fldAssignee',
  name: '多选字段',
  type: 4,
  options: [
    { id: 'optTai', name: '用户A' },
    { id: 'optShen', name: '用户B' },
  ],
};
const descField: FieldDef = { id: 'fldDesc', name: '文本字段', type: 1, options: [] };
const createdField: FieldDef = { id: 'fldCreated', name: '创建时间', type: 1001, options: [] };
const attachmentField: FieldDef = { id: 'fldAtt', name: '附件字段', type: 17, options: [] };
const userField: FieldDef = { id: 'fldCreator', name: '人员字段', type: 11, options: [] };
const duplicateField: FieldDef = { id: 'fldDesc2', name: '文本字段', type: 1, options: [] };

const schema: TableSchema = {
  id: 'tblTest',
  name: '示例表',
  recordCount: 3,
  timeZone: 'Asia/Shanghai',
  fields: [descField, statusField, assigneeField, priorityField, createdField, attachmentField, userField, duplicateField],
  views: [],
};

test('normalizeValue：文本分段拼接 / 空值', () => {
  assert.equal(normalizeValue(descField, [{ text: '文本一', type: 'text' }, { text: '文本二', type: 'text' }]), '文本一文本二');
  assert.equal(normalizeValue(descField, null), null);
  assert.equal(normalizeValue(descField, [{ text: '', type: 'text' }]), null);
});

test('normalizeValue：单选/多选转选项名，未知 id 原样保留', () => {
  assert.equal(normalizeValue(statusField, 'optOpen'), '选项A');
  assert.equal(normalizeValue(statusField, 'optUnknown'), 'optUnknown');
  assert.deepEqual(normalizeValue(assigneeField, ['optTai', 'optShen']), ['用户A', '用户B']);
  assert.deepEqual(normalizeValue(assigneeField, []), null);
});

test('normalizeValue：人员转姓名数组 / 附件精简结构', () => {
  assert.deepEqual(normalizeValue(userField, { users: [{ userId: 'u1', name: '用户C' }] }), ['用户C']);
  assert.deepEqual(
    normalizeValue(attachmentField, [
      { name: 'image.png', mimeType: 'image/png', size: 123, attachmentToken: 'tok1', width: 100, height: 200 },
    ]),
    [{ name: 'image.png', mimeType: 'image/png', size: 123, token: 'tok1' }]
  );
  assert.equal(normalizeValue(attachmentField, []), null);
});

test('normalizeValue：日期/创建时间格式化为表时区字符串', () => {
  assert.equal(normalizeValue(createdField, 1715325089), '2024-05-10 15:11:29');
  assert.equal(normalizeValue(createdField, 1715325089000), '2024-05-10 15:11:29');
  assert.equal(normalizeValue(createdField, null), null);
});

test('buildFieldLabels：重名字段追加 id 防止覆盖', () => {
  const labels = buildFieldLabels(schema);
  assert.equal(labels.get('fldDesc'), '文本字段 (fldDesc)');
  assert.equal(labels.get('fldDesc2'), '文本字段 (fldDesc2)');
  assert.equal(labels.get('fldStatus'), '单选字段');
  assert.equal(resolveField(schema, '单选字段'), statusField);
  assert.equal(resolveField(schema, 'fldStatus'), statusField);
  assert.throws(() => resolveField(schema, '文本字段'), /不唯一/);
  assert.throws(() => resolveField(schema, '不存在'), /找不到字段/);
});

test('filter：选项名/id、多选、文本、日期比较', () => {
  const match = (field: FieldDef, raw: unknown, op: any, value: unknown) =>
    matchCondition(field, raw, normalizeValue(field, raw), op, value, 'Asia/Shanghai');

  assert.equal(match(statusField, 'optOpen', 'eq', '选项A'), true);
  assert.equal(match(statusField, 'optOpen', 'eq', '选项B'), false);
  assert.equal(match(statusField, 'optOpen', 'eq', 'optOpen'), true);
  assert.equal(match(assigneeField, ['optTai'], 'eq', '用户A'), true);
  assert.equal(match(assigneeField, ['optShen'], 'eq', '用户A'), false);
  assert.equal(match(assigneeField, ['optTai', 'optShen'], 'contains', '用户B'), true);
  assert.equal(match(descField, [{ text: '示例文本内容', type: 'text' }], 'contains', '文本'), true);
  assert.equal(match(descField, [{ text: '示例文本内容', type: 'text' }], 'not_contains', '不存在'), true);

  assert.equal(parseDateToMs('2026-07-01'), Date.UTC(2026, 6, 1));
  assert.equal(parseDateToMs(['ExactDate', 1782835200000]), 1782835200000);
  assert.equal(match(createdField, 1785000000, 'gt', '2026-07-01'), true);
  assert.equal(match(createdField, 1785000000, 'gt', ['ExactDate', 1785000000 * 1000]), false);
  assert.equal(match(createdField, 1785000000, 'gte', 1785000000), true);
  assert.equal(match(createdField, null, 'empty', undefined), true);
  assert.equal(match(descField, '', 'empty', undefined), true);
  assert.equal(match(descField, 'abc', 'not_empty', undefined), true);
});

test('视图筛选：ExactDate + 选项 contains 组合条件', () => {
  const viewFilter = {
    conjunction: 'and' as const,
    conditions: [
      { fieldId: 'fldCreated', fieldType: 1001, operator: 'isGreater', value: ['ExactDate', 1782835200000] },
      { fieldId: 'fldStatus', fieldType: 3, operator: 'contains', value: ['optOpen', 'optDoing'] },
    ],
  };
  const compiled = compileViewFilter(schema, viewFilter);
  assert.deepEqual(compiled.warnings, []);
  const rawOk = { fldCreated: 1785000000, fldStatus: 'optOpen', fldDesc: [], fldAssignee: [], fldPriority: null, fldAtt: null, fldCreator: null, fldDesc2: [] };
  const normOk = Object.fromEntries(schema.fields.map((f) => [f.id, normalizeValue(f, (rawOk as any)[f.id])]));
  assert.equal(compiled.predicate(rawOk, normOk), true);

  const rawOld = { ...rawOk, fldCreated: 1700000000 };
  const normOld = Object.fromEntries(schema.fields.map((f) => [f.id, normalizeValue(f, (rawOld as any)[f.id])]));
  assert.equal(compiled.predicate(rawOld, normOld), false);

  const rawClosed = { ...rawOk, fldStatus: 'optClosed' };
  const normClosed = Object.fromEntries(schema.fields.map((f) => [f.id, normalizeValue(f, (rawClosed as any)[f.id])]));
  assert.equal(compiled.predicate(rawClosed, normClosed), false);
});

test('视图筛选：不支持的运算符/未知字段给出 warning 并忽略', () => {
  const compiled = compileViewFilter(schema, {
    conditions: [
      { fieldId: 'fldStatus', operator: 'isWithin', value: ['optOpen'] },
      { fieldId: 'fldMissing', operator: 'is', value: ['x'] },
    ],
  });
  assert.equal(compiled.warnings.length, 2);
  assert.equal(compiled.predicate({}, {}), true);
});

test('排序：按视图 sortInfo 选项顺序（值1在前）+ 兜底 rank', () => {
  const makeRow = (recordId: string, raw: Record<string, unknown>, rank: string): RowLike => ({
    recordId,
    rawValues: raw,
    values: Object.fromEntries(schema.fields.map((f) => [f.id, normalizeValue(f, raw[f.id])])),
    rank,
  });
  const rows = [
    makeRow('recC', { fldPriority: 'opt3' }, 'i003'),
    makeRow('recB', { fldPriority: 'opt1' }, 'i002'),
    makeRow('recA', { fldPriority: 'opt2' }, 'i001'),
    makeRow('recD', { fldPriority: 'opt1' }, 'i004'),
    makeRow('recE', { fldPriority: null }, 'i000'),
  ];
  sortRows(rows, schema, {
    id: 'v',
    name: 'v',
    type: 1,
    visibleFields: [],
    allFields: [],
    filter: null,
    sort: [{ fieldId: 'fldPriority', desc: false }],
  });
  // 同级按 rank；空值靠后
  assert.deepEqual(rows.map((r) => r.recordId), ['recB', 'recD', 'recA', 'recC', 'recE']);
  // 无视图时按 rank 兜底
  const rows2 = [
    makeRow('recB', {}, 'i002'),
    makeRow('recA', {}, 'i001'),
  ];
  sortRows(rows2, schema, null);
  assert.deepEqual(rows2.map((r) => r.recordId), ['recA', 'recB']);
});

test('resolveUserFilters：解析字段名并校验操作符/缺值', () => {
  const conds = resolveUserFilters(schema, [{ field: '单选字段', op: 'eq', value: '选项A' }]);
  assert.equal(conds.length, 1);
  assert.equal(conds[0].field.id, 'fldStatus');
  assert.throws(() => resolveUserFilters(schema, [{ field: '单选字段', op: 'like', value: 'x' }]), /不支持/);
  assert.throws(() => resolveUserFilters(schema, [{ field: '单选字段', op: 'eq' }]), /缺少 value/);
  assert.equal(resolveUserFilters(schema, [{ field: '单选字段', op: 'empty' }])[0].op, 'empty');
});
