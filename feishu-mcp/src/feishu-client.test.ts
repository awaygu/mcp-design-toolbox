// feishu-client.test.ts — 链接解析单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAttachmentDownloadUrl, driveStreamHost, parseFeishuLink } from './feishu-client.js';

test('解析 wiki 链接 + table/view 参数', () => {
  const link = parseFeishuLink(
    'https://tenant-a.feishu.cn/wiki/WikiTokenExample00000000001?table=tblExampleTable001&view=vewExampleView001'
  );
  assert.equal(link.host, 'https://tenant-a.feishu.cn');
  assert.equal(link.kind, 'wiki');
  assert.equal(link.token, 'WikiTokenExample00000000001');
  assert.equal(link.tableId, 'tblExampleTable001');
  assert.equal(link.viewId, 'vewExampleView001');
});

test('解析 base 链接（无协议自动补全）', () => {
  const link = parseFeishuLink('tenant-a.feishu.cn/base/AppTokenExample000000000001?table=tblA&view=vewB');
  assert.equal(link.host, 'https://tenant-a.feishu.cn');
  assert.equal(link.kind, 'base');
  assert.equal(link.token, 'AppTokenExample000000000001');
  assert.equal(link.tableId, 'tblA');
  assert.equal(link.viewId, 'vewB');
});

test('纯 app token 使用默认域名；无域名报错', () => {
  const link = parseFeishuLink('AppTokenExample000000000001', 'https://x.feishu.cn');
  assert.equal(link.host, 'https://x.feishu.cn');
  assert.equal(link.kind, 'base');
  assert.equal(link.token, 'AppTokenExample000000000001');
  assert.throws(() => parseFeishuLink('AppTokenExample000000000001'), /缺少域名/);
});

test('无法识别的链接/空串报错', () => {
  assert.throws(() => parseFeishuLink(''), /缺少飞书文档链接/);
  assert.throws(() => parseFeishuLink('https://x.feishu.cn/docx/abc'), /无法从链接中识别/);
  assert.throws(() => parseFeishuLink('not a link'), /无法识别/);
});

test('附件下载 URL：内部文件域名 + bitablePerm.extra 权限参数', () => {
  assert.equal(driveStreamHost('https://tenant-a.feishu.cn'), 'https://internal-api-drive-stream.feishu.cn');
  assert.equal(driveStreamHost('https://xxx.larksuite.com'), 'https://internal-api-drive-stream.larksuite.com');
  const raw = buildAttachmentDownloadUrl({
    host: 'https://tenant-a.feishu.cn',
    tableId: 'tblExampleTable001',
    rev: 8475,
    fieldId: 'fldExampleAttachment001',
    recordId: 'recExampleRecord002',
    cellTokens: ['tokA', 'tokB'],
    token: 'tokA',
  });
  const u = new URL(raw);
  assert.equal(u.origin, 'https://internal-api-drive-stream.feishu.cn');
  assert.equal(u.pathname, '/space/api/box/stream/download/all/tokA/');
  assert.equal(u.searchParams.get('mount_point'), 'bitable');
  assert.deepEqual(JSON.parse(u.searchParams.get('extra') || '{}'), {
    bitablePerm: {
      tableId: 'tblExampleTable001',
      rev: 8475,
      attachments: { fldExampleAttachment001: { recExampleRecord002: ['tokA', 'tokB'] } },
    },
  });
});
