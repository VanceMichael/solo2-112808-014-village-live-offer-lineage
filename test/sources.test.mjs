import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { makeSourceServer } from '../sources/serve.mjs';

async function readSample(name) {
  const file = new URL(`../samples/${name}.json`, import.meta.url);
  return JSON.parse(await readFile(file, 'utf8'));
}

const names = await readSample('index');
const samples = Object.fromEntries(
  await Promise.all(names.map(async (name) => [name, await readSample(name)]))
);

test('资料端提供完整清单和原始记录', async () => {
  const server = await makeSourceServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}/feeds`;
    const index = await fetch(base);
    assert.equal(index.status, 200);
    assert.deepEqual(await index.json(), names);

    await Promise.all(names.map(async (name) => {
      const reply = await fetch(`${base}/${name}`);
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), samples[name], name);
    }));
    assert.equal((await fetch(`${base}/unknown`)).status, 404);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
});

test('资料记录的主键与列名一致', () => {
  for (const [name, rows] of Object.entries(samples)) {
    assert.ok(rows.length > 0, name);
    const ids = new Set();
    for (const row of rows) {
      assert.deepEqual(Object.keys(row), Object.keys(rows[0]), name);
      assert.equal(typeof row.id, 'string');
      assert.ok(!ids.has(row.id), `${name} ${row.id}`);
      ids.add(row.id);
    }
  }
});

const references = [
  [
    "items",
    "evidence_ids",
    "*",
    "evidence",
    "id"
  ],
  [
    "quotas",
    "item",
    "",
    "items",
    "id"
  ],
  [
    "quotas",
    "channel_code",
    "",
    "policy",
    "channel_code"
  ],
  [
    "listing_offers",
    "channel_code",
    "",
    "policy",
    "channel_code"
  ],
  [
    "listing_offers",
    "parcels",
    "*",
    "items",
    "id"
  ],
  [
    "order_callbacks",
    "listing",
    "",
    "listing_offers",
    "listing"
  ],
  [
    "supplier_facts",
    "order_ref",
    "",
    "order_callbacks",
    "order_ref"
  ],
  [
    "supplier_facts",
    "item",
    "",
    "items",
    "id"
  ],
  [
    "transfer_policy",
    "item",
    "",
    "items",
    "id"
  ],
  [
    "buyer_replies",
    "source_order",
    "",
    "order_callbacks",
    "order_ref"
  ],
  [
    "buyer_replies",
    "offer",
    "",
    "listing_offers",
    "id"
  ]
];

test('来源中用于关联的记录编号可定位', () => {
  for (const [table, field, flag, target, key] of references) {
    const known = new Set(samples[target].map((row) => row[key]));
    for (const row of samples[table]) {
      const cell = row[field];
      const values = flag === '*' ? cell.split(',') : [cell];
      for (const value of values) {
        if (value === null && flag === '?') continue;
        assert.ok(known.has(value), `${table} ${row.id} 的 ${field} 引用无法定位`);
      }
    }
  }
});

test('原始资料可按业务编号和时点交叉核对', () => {
  const proposed = samples.listing_offers.find(({ publication }) => publication === 'draft');
  const [mainParcel, teaParcel] = proposed.parcels.split(',').map((id) => samples.items.find((item) => item.id === id));
  const mainEvidence = samples.evidence.find(({ id }) => id === mainParcel.evidence_ids);
  assert.equal(mainEvidence.category, mainParcel.category);
  assert.notEqual(proposed.stated_category, mainParcel.category);
  assert.equal(proposed.tea_statement.category, teaParcel.category);
  assert.ok(Date.parse(samples.order_callbacks.find((row) => row.id === 'T2').received_at) > Date.parse(samples.listing_offers.find((row) => row.id === 'B3').from));
  const unknown = samples.order_callbacks.find(({ order_ref, occurred_at }) => order_ref === 'C88' && occurred_at === null);
  assert.equal(samples.listing_offers.filter(({ listing, publication }) => listing === unknown.listing && publication === 'published').length, 2);
  assert.notEqual(samples.buyer_replies[0].reply, samples.buyer_replies[1].reply);
  assert.equal(samples.supplier_facts.find(({ id }) => id === 'F1').order_ref, samples.buyer_replies[0].source_order);
});
