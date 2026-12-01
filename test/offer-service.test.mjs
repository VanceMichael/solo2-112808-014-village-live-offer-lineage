import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { createOfferService, createSampleOfferService, itemUnits } from '../sources/offer-service.mjs';
import { createOfferServer } from '../sources/app.mjs';

async function readSample(name) {
  return JSON.parse(await readFile(new URL(`../samples/${name}.json`, import.meta.url), 'utf8'));
}

const names = await readSample('index');
const samples = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readSample(name)])));

function clone() {
  return structuredClone(samples);
}

// ---------------------------------------------------------------------------
// 货盘陈述
// ---------------------------------------------------------------------------

test('草稿里品类跨到不适用批号，整版停用且不沿用旧声明', async () => {
  const service = await createSampleOfferService();
  const draft = service.statements().find(({ offer }) => offer === 'B4');
  assert.equal(draft.state, 'unavailable');
  assert.equal(draft.speakable, false);
  assert.ok(draft.blocking.some(({ code }) => code === 'statement_mismatch'));
  assert.ok(draft.blocking.some(({ message }) => message.includes('柿饼') && message.includes('柿果干')));
});

test('已发布且声明、材料、时段、余量都成立时才可讲', async () => {
  const service = await createSampleOfferService();
  const host = service.host({ listing: 'K-11' });
  assert.deepEqual(host.speakable.map(({ offer }) => offer), ['B2', 'B3']);
  assert.deepEqual(host.not_speakable.map(({ offer }) => offer), ['B4']);
  for (const version of host.speakable) {
    assert.ok(version.say.length === 2);
    assert.equal(version.say[1].role, 'last');
  }
});

test('材料覆盖段不含发货日时停用', async () => {
  const tables = clone();
  tables.evidence.find(({ id }) => id === 'P1').cover_to = '2026-12-08';
  const service = createOfferService(tables);
  const statements = service.statements();
  for (const id of ['B1', 'B2']) {
    const statement = statements.find(({ offer }) => offer === id);
    assert.equal(statement.state, 'unavailable', id);
    assert.ok(statement.blocking.some(({ code }) => code === 'evidence_cover'), id);
  }
});

test('材料产地或净重与批号不符时停用', async () => {
  const origin = clone();
  origin.evidence.find(({ id }) => id === 'P2').origin = 'valley';
  assert.equal(createOfferService(origin).statements().find(({ offer }) => offer === 'B3').state, 'unavailable');

  const weight = clone();
  weight.evidence.find(({ id }) => id === 'P3').weight_g = 120;
  assert.equal(createOfferService(weight).statements().find(({ offer }) => offer === 'B2').state, 'unavailable');
});

test('缺材料或缺末项茶包声明时停用', async () => {
  const missing = clone();
  missing.items.find(({ id }) => id === 'S2').evidence_ids = 'P1,P404';
  assert.equal(createOfferService(missing).statements().find(({ offer }) => offer === 'B3').state, 'unavailable');

  const noTea = clone();
  noTea.listing_offers.find(({ id }) => id === 'B2').tea_statement = null;
  assert.equal(createOfferService(noTea).statements().find(({ offer }) => offer === 'B2').state, 'unavailable');
});

// ---------------------------------------------------------------------------
// 回调定位与订单判定
// ---------------------------------------------------------------------------

test('按广告版本的渠道用回调里的版本定位承诺', async () => {
  const service = await createSampleOfferService();
  const order = service.order('C85');
  assert.equal(order.order_ref, 'C85');
  assert.equal(order.status, 'shipped');
  assert.equal(order.promised.offer, 'B1');
  assert.deepEqual(order.shipped_parcels.map(({ package_ref }) => package_ref), ['PT44']);
});

test('按实际下单时间的渠道用发生时间定位承诺，不用接收时间', async () => {
  const service = await createSampleOfferService();
  const order = service.order('C86');
  // occurred_at 10:32 落在 B2 的 10:00-10:35，而不是 10:45 接收时的 B3。
  assert.equal(order.promised.offer, 'B2');
  assert.equal(order.status, 'awaiting_confirmation');
  assert.ok(order.reasons.some((message) => message.includes('waiting_stock')));
});

test('缺少可定位承诺的回调时暂挂，不择一版本，并保留可能用量', async () => {
  const service = await createSampleOfferService();
  const order = service.order('C88');
  assert.equal(order.status, 'pending');
  assert.deepEqual(order.holds.map(({ offer }) => offer).sort(), ['B2', 'B3']);
  assert.ok(order.holds.every(({ units }) => units === 1));
  assert.ok(order.actions.some((message) => message.includes('向平台确认')));
});

test('退款回执不明时保留货并阻止同一件再配单', async () => {
  const service = await createSampleOfferService();
  const order = service.order('C87');
  assert.equal(order.status, 'action_required');
  assert.equal(order.holds[0].type, 'refund_hold');
  assert.ok(order.reasons.some((message) => message.includes('退款回执不明')));
});

test('退款已回执的订单终止，不再占用实物', () => {
  const tables = clone();
  tables.order_callbacks.push({
    ...tables.order_callbacks.find(({ id }) => id === 'T3'),
    id: 'T9',
    kind: 'refunded',
    order_ref: 'C87'
  });
  const service = createOfferService(tables);
  assert.equal(service.order('C87').status, 'cancelled');
  assert.equal(itemUnits(service.snapshot(), 'S2').contested, 0);
  assert.equal(itemUnits(service.snapshot(), 'S2').allocated, 0);
});

test('退款不明且下单时间也说不清时，沿用该直播号的可能货盘', () => {
  const tables = clone();
  tables.order_callbacks = tables.order_callbacks.filter(({ order_ref }) => order_ref !== 'C87');
  const template = tables.order_callbacks.find(({ order_ref }) => order_ref === 'C88');
  tables.order_callbacks.push({ ...template, id: 'X1', order_ref: 'C90', kind: 'refund_requested', units: 2, occurred_at: null, received_at: null });
  tables.order_callbacks.push({ ...template, id: 'X2', order_ref: 'C90', kind: 'refund_pending', occurred_at: null });
  const service = createOfferService(tables);
  const order = service.order('C90');
  assert.equal(order.status, 'action_required');
  assert.deepEqual(order.holds[0].items.sort(), ['S1', 'S2', 'S3']);
});

test('已发出的包件保留真实货盘，另一供方换品撤不掉已发部分', () => {
  const tables = clone();
  // B2 之后该直播号整版换成 S2+S3；C85 的另一件由 S1 的供方发出。
  tables.supplier_facts.push({
    id: 'F9',
    order_ref: 'C85',
    item: 'S1',
    units: 5,
    package_ref: 'PT45',
    event: 'shipped',
    occurred_at: '2026-12-05T10:38:00Z'
  });
  const service = createOfferService(tables);
  const order = service.order('C85');
  assert.equal(order.status, 'shipped');
  assert.deepEqual(order.shipped_parcels.map(({ package_ref }) => package_ref).sort(), ['PT44', 'PT45']);
  assert.equal(order.protected_shipments, true);
  const parcels = service.operations().parcels;
  assert.equal(parcels.find(({ item }) => item === 'S1').shipped, 5);
  assert.equal(parcels.find(({ item }) => item === 'S3').shipped, 5);
});

test('已发包件不在任何已发布货盘时按供货事实保留并指向责任方', () => {
  const tables = clone();
  tables.supplier_facts.push({
    id: 'F9',
    order_ref: 'C86',
    item: 'S2',
    units: 2,
    package_ref: 'PT51',
    event: 'shipped',
    occurred_at: '2026-12-05T10:47:00Z'
  });
  const service = createOfferService(tables);
  const order = service.order('C86');
  assert.equal(order.status, 'shipped');
  assert.equal(order.promised.source, 'supplier_fact');
  assert.ok(order.actions.some((message) => message.includes('追责')));
});

test('替代货缺少验收证据时不确认发货', () => {
  const tables = clone();
  // C86 实际下单落在替代版 B3 的时段，买家也已接受 B3；但 B3 的材料产地与批号不符。
  tables.order_callbacks.find(({ id }) => id === 'T2').occurred_at = '2026-12-05T10:40:00Z';
  tables.buyer_replies = [{ id: 'BCR9', source_order: 'C86', offer: 'B3', reply: 'accepted', received_at: '2026-12-05T10:56:00Z' }];
  tables.evidence.find(({ id }) => id === 'P2').origin = 'valley';
  const order = createOfferService(tables).order('C86');
  assert.equal(order.promised.offer, 'B3');
  assert.equal(order.status, 'action_required');
  assert.ok(order.reasons.some((message) => message.includes('产地')));
});

test('买家接受替代承诺后才算待确认，拒绝则不按替代货发货', async () => {
  const service = await createSampleOfferService();
  const accepted = service.order('C85');
  assert.equal(accepted.status, 'shipped');
  const refused = service.order('C86');
  assert.equal(refused.status, 'awaiting_confirmation');
});

test('买家拒绝替代版本时订单不得落到该版本', () => {
  const tables = clone();
  // C86 的原始承诺是 B2；B3 被买家拒绝。
  const service = createOfferService(tables);
  const order = service.order('C86');
  assert.notEqual(order.status, 'confirmed');
  assert.ok(order.status === 'awaiting_confirmation' || order.status === 'action_required');
});

test('仓位不足时不确认发货', () => {
  const tables = clone();
  tables.items.find(({ id }) => id === 'S1').capacity = 6;
  const order = createOfferService(tables).order('C86');
  assert.equal(order.status, 'action_required');
  assert.ok(order.reasons.some((message) => message.includes('余量')));
});

test('补传订单落在旧上架号的有效时段时，按渠道契约定位旧承诺', async () => {
  const service = await createSampleOfferService();
  const resolved = service.resolvePromise({
    channel_code: 'StreamB',
    listing: 'K-11',
    occurred_at: '2026-12-05T10:20:00Z'
  });
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.offer, 'B2');
  assert.equal(resolved.by, 'time');
});

test('证据不足以定位承诺时 resolvePromise 明确返回未决', async () => {
  const service = await createSampleOfferService();
  const noTime = service.resolvePromise({ channel_code: 'StreamB', listing: 'K-11' });
  assert.equal(noTime.resolved, false);
  const noVersion = service.resolvePromise({ channel_code: 'StreamA', listing: 'A-11' });
  assert.equal(noVersion.resolved, false);
  const unknownListing = service.resolvePromise({ channel_code: 'StreamA', listing: 'A-99', revision: 1 });
  assert.equal(unknownListing.resolved, false);
});

// ---------------------------------------------------------------------------
// 渠道份额与运营视图
// ---------------------------------------------------------------------------

test('同一货批分给两个渠道，调剂要等 transfer_after 且需供方确认', async () => {
  const service = await createSampleOfferService();
  const before = service.item('S1', { asOf: '2026-12-05T12:00:00Z' });
  assert.ok(before.shares.shares.every(({ transfer_open }) => transfer_open === false));
  assert.equal(before.shares.transferable_total, 0);

  const after = service.item('S1', { asOf: '2026-12-05T18:00:00Z' });
  assert.ok(after.shares.shares.every(({ transfer_open }) => transfer_open === true));
  assert.equal(after.shares.requires_confirmation, true);
  assert.equal(after.shares.transferable_total, 0, '需供方确认时未确认的余额不可直接调剂');
  assert.ok(after.shares.shares.every(({ transfer_pending_confirmation }) => transfer_pending_confirmation >= 0));
});

test('不需要供方确认时，到点后的剩余份额可以调剂', () => {
  const tables = clone();
  tables.transfer_policy = [{ id: 'L1', item: 'S1', requires_confirmation: false }];
  const shares = createOfferService(tables).item('S1', { asOf: '2026-12-05T18:00:00Z' }).shares;
  assert.ok(shares.transferable_total > 0);
});

test('运营能看到跨渠道组合的真实余量、补偿与结算方', async () => {
  const service = await createSampleOfferService();
  const operations = service.operations({ asOf: '2026-12-05T12:00:00Z' });
  const combined = operations.listings.find(({ listing }) => listing === 'K-11');
  assert.ok(combined.channels.includes('StreamB'));
  const main = combined.parcels.find(({ item }) => item === 'S1');
  assert.equal(main.capacity, 12);
  assert.equal(main.allocated, main.shipped + main.committed + main.pending + main.contested);
  assert.equal(main.remaining, main.capacity - main.allocated);
  assert.ok(combined.compensation.length > 0);
  assert.ok(combined.settlement.every(({ channel_code }) => channel_code.startsWith('Stream')));
});

test('仓库只看到已确认和已发货的订单', async () => {
  const service = await createSampleOfferService();
  const warehouse = service.warehouse();
  assert.deepEqual(warehouse.map(({ order_ref }) => order_ref).sort(), ['C85']);
  assert.equal(warehouse[0].status, 'shipped');
});

test('未知订单和未知批号返回 404', async () => {
  const service = await createSampleOfferService();
  assert.throws(() => service.order('NOPE'), (error) => error.status === 404);
  assert.throws(() => service.item('NOPE'), (error) => error.status === 404);
});

test('资料结构错误在构造服务时暴露', () => {
  const tables = clone();
  tables.listing_offers[0].publication = 'maybe';
  assert.throws(() => createOfferService(tables), (error) => error.code === 'SCHEMA');
});

// ---------------------------------------------------------------------------
// HTTP 接口
// ---------------------------------------------------------------------------

test('HTTP 接口按角色读取承诺', async () => {
  const server = await createOfferServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);

    const host = await (await fetch(`${base}/views/host?listing=K-11`)).json();
    assert.deepEqual(host.speakable.map(({ offer }) => offer), ['B2', 'B3']);

    const orders = await (await fetch(`${base}/orders`)).json();
    assert.equal(orders.length, 4);
    assert.equal((await fetch(`${base}/orders/NOPE`)).status, 404);

    const resolved = await fetch(`${base}/promises/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel_code: 'StreamA', listing: 'A-11', revision: 1 })
    });
    assert.equal((await resolved.json()).offer, 'B1');

    const bad = await fetch(`${base}/promises/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ listing: 'A-11' })
    });
    assert.equal(bad.status, 400);

    const operations = await (await fetch(`${base}/operations?as_of=2026-12-05T18:00:00Z`)).json();
    assert.ok(operations.listings.length >= 2);

    const notAllowed = await fetch(`${base}/orders`, { method: 'DELETE' });
    assert.equal(notAllowed.status, 405);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
});

// ---------------------------------------------------------------------------
// 逐件核算与跨渠道组合
// ---------------------------------------------------------------------------

test('只发出组合中的一项时，另一项仍只算占用而不算已发', async () => {
  const service = await createSampleOfferService();
  const S1 = service.item('S1');
  const S3 = service.item('S3');
  // C85 只发出了茶包 S3（PT44），主商品 S1 仍在 C85 名下占用。
  assert.equal(S3.shipped, 5);
  assert.equal(S1.shipped, 0);
  assert.equal(S1.by_order.find(({ order_ref }) => order_ref === 'C85').status, 'committed');
});

test('一个订单只发出部分批号时，逐件状态互不串用', () => {
  const tables = clone();
  tables.supplier_facts = tables.supplier_facts.filter(({ id }) => id !== 'F2');
  tables.supplier_facts.push({
    id: 'F8',
    order_ref: 'C86',
    item: 'S3',
    units: 5,
    package_ref: 'PT52',
    event: 'shipped',
    occurred_at: '2026-12-05T10:50:00Z'
  });
  const service = createOfferService(tables);
  const S1 = service.item('S1');
  const S3 = service.item('S3');
  const s1ForC86 = S1.by_order.find(({ order_ref }) => order_ref === 'C86');
  const s3ForC86 = S3.by_order.find(({ order_ref }) => order_ref === 'C86');
  assert.equal(s3ForC86.status, 'shipped');
  assert.notEqual(s1ForC86.status, 'shipped');
  assert.equal(service.order('C86').status, 'shipped');
});

test('取消旧上架号后补传的旧订单，仍按实际下单时间落到当日旧承诺', () => {
  const tables = clone();
  // 模拟运营撤销 B3，只留 B2；平台随后补传一笔落在 B3 时段（10:40）的旧订单。
  tables.listing_offers = tables.listing_offers.filter(({ id }) => id !== 'B3');
  tables.order_callbacks.push({
    id: 'T20',
    channel_code: 'StreamB',
    listing: 'K-11',
    revision: null,
    order_ref: 'C95',
    kind: 'paid',
    units: 2,
    occurred_at: '2026-12-05T10:40:00Z',
    received_at: '2026-12-05T23:00:00Z'
  });
  const service = createOfferService(tables);
  const resolved = service.resolvePromise({ channel_code: 'StreamB', listing: 'K-11', occurred_at: '2026-12-05T10:40:00Z' });
  // B3 已撤销，10:40 不再落在任何已发布版本上：这类补传必须暂挂，不能顺延到 B2。
  assert.equal(resolved.resolved, false);
  assert.equal(service.order('C95').status, 'pending');
});

test('运营补偿清单能指出接续供货或退款的一方', async () => {
  const service = await createSampleOfferService();
  const combined = service.operations().listings.find(({ listing }) => listing === 'K-11');
  const modes = new Set(combined.settlement.map(({ mode }) => mode));
  assert.ok(modes.has('hold_for_platform_evidence'));
  const pieces = combined.compensation.flatMap(({ actions }) => actions);
  assert.ok(pieces.some((message) => message.includes('平台') || message.includes('退款')));
});
