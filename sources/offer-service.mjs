/**
 * 村播货盘承诺服务。
 *
 * 数据来源是 samples/ 下各方分别报告的事实（见 sources/serve.mjs 与 README）。
 * 本模块把同一份事实推导成三类结果：
 *   1. 货盘陈述：这一版能不能讲、能讲哪些承诺、为什么暂时停用；
 *   2. 订单判定：每笔订单落到哪一版承诺、包裹归属、以及下一步由谁处理；
 *   3. 运营视图：跨渠道组合货盘的真实余量、可能要给顾客补什么、由哪边退款或接续。
 *
 * 关键约束：
 *   - 品类、产地、规格、发货日期段任一项跨到不适用批号，该版整版停用，不沿用旧声明；
 *   - 平台回调说不清顾客看到的承诺时暂挂，绝不择一默认发货，并保留可能已用货量；
 *   - 已由供方发出的包件保留它真正引用的货盘与供货范围，单边换品撤不掉别的供方已发部分；
 *   - 渠道契约只决定"用广告版本还是实际下单时间"识别生效承诺，不决定退款是否生效；
 *     退款回执不明时，同一件货不能既退款又配给订单。
 */
import { readFile } from 'node:fs/promises';

const FEEDS = [
  'evidence',
  'items',
  'policy',
  'quotas',
  'listing_offers',
  'order_callbacks',
  'supplier_facts',
  'transfer_policy',
  'buyer_replies'
];

const CALLBACK_KNOWN = new Set(['paid', 'refunded', 'refund_requested', 'refund_pending', 'refund_unknown', 'refund_unclear']);

function emptyTables() {
  return Object.fromEntries(FEEDS.map((name) => [name, []]));
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function parseCsv(value) {
  if (value === null || value === undefined || value === '') return [];
  return String(value).split(',').map((part) => part.trim()).filter(Boolean);
}

function unique(values) {
  return [...new Set(values)];
}

function dayOf(value) {
  if (value === null || value === undefined) return null;
  return String(value).slice(0, 10);
}

function toMs(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function unitList(entry) {
  const units = [];
  for (let i = 0; i < (entry.units ?? 0); i += 1) units.push(i + 1);
  return units;
}

function overlapsDays(fromDay, toDay, coverFrom, coverTo) {
  if (!coverFrom && !coverTo) return true;
  return coverFrom <= toDay && coverTo >= fromDay;
}

function schemaError(errors) {
  const failure = new Error(errors.join('；'));
  failure.code = 'SCHEMA';
  failure.errors = errors;
  return failure;
}

function validateTables(tables) {
  const errors = [];
  for (const name of FEEDS) {
    if (!Array.isArray(tables[name])) errors.push(`资料 ${name} 不是数组`);
  }
  if (errors.length) throw schemaError(errors);
  for (const offer of tables.listing_offers) {
    if (!['published', 'draft'].includes(offer.publication)) {
      errors.push(`货盘 ${offer.id} 的 publication 无法识别：${offer.publication}`);
    }
    if (offer.from === null && offer.to !== null) {
      errors.push(`货盘 ${offer.id} 只有结束时间，没有开始时间`);
    }
    if (offer.from !== null && offer.to !== null && Date.parse(offer.to) <= Date.parse(offer.from)) {
      errors.push(`货盘 ${offer.id} 的直播时段结束不晚于开始`);
    }
    if (!parseCsv(offer.parcels).length) errors.push(`货盘 ${offer.id} 没有批号`);
  }
  for (const callback of tables.order_callbacks) {
    if (!CALLBACK_KNOWN.has(callback.kind)) {
      errors.push(`回调 ${callback.id} 的 kind 无法识别：${callback.kind}`);
    }
    if (!Number.isInteger(callback.units) || callback.units < 0) {
      errors.push(`回调 ${callback.id} 的 units 不是非负整数`);
    }
  }
  for (const fact of tables.supplier_facts) {
    if (!Number.isInteger(fact.units) || fact.units < 0) {
      errors.push(`供货事实 ${fact.id} 的 units 不是非负整数`);
    }
  }
  if (errors.length) throw schemaError(errors);
}

// ---------------------------------------------------------------------------
// 快照与回调定位
// ---------------------------------------------------------------------------

function operationWindows(offers) {
  // 已发布版本按 from 排序。每个操作的结束取"下一版开始"与"本版自报结束"中较早者：
  // 旧上架号被取消后，空档里的补传订单不会顺延成当前正播的组合。
  if (!offers.length) return [];
  const windows = [];
  for (let i = 0; i < offers.length; i += 1) {
    const offer = offers[i];
    const nextStart = offers[i + 1]?.fromMs ?? Infinity;
    const ownEnd = offer.toMs ?? Infinity;
    windows.push({
      start: offer.fromMs ?? -Infinity,
      end: Math.min(nextStart, ownEnd),
      offers: [offer]
    });
  }
  return windows;
}

function windowOffersAt(windows, ms) {
  if (ms === null) return [];
  for (const window of windows) {
    if (ms >= window.start && ms < window.end) return window.offers;
  }
  return [];
}

function buildSnapshot(tables) {
  validateTables(tables);

  const items = new Map(tables.items.map((row) => [row.id, row]));
  const offers = tables.listing_offers
    .map((row) => {
      const parcels = parseCsv(row.parcels);
      const mainParcel = items.get(parcels[0]) ?? null;
      return {
        ...row,
        parcels,
        fromMs: row.from === null ? null : toMs(row.from),
        toMs: row.to === null ? null : toMs(row.to),
        dispatchDay: dayOf(row.dispatch_on),
        mainParcel,
        stated: {
          category: row.stated_category,
          origin: row.stated_origin,
          weight_g: row.stated_weight_g
        }
      };
    })
    .sort((left, right) => (left.revision ?? 0) - (right.revision ?? 0));

  const publishedByListing = new Map();
  for (const offer of offers.filter((row) => row.publication === 'published')) {
    if (!publishedByListing.has(offer.listing)) publishedByListing.set(offer.listing, []);
    publishedByListing.get(offer.listing).push(offer);
  }
  for (const list of publishedByListing.values()) list.sort((a, b) => (a.fromMs ?? Infinity) - (b.fromMs ?? Infinity));
  const windowsByListing = new Map();
  for (const [listing, list] of publishedByListing) windowsByListing.set(listing, operationWindows(list));

  const callbacksByOrder = new Map();
  for (const row of tables.order_callbacks) {
    if (!callbacksByOrder.has(row.order_ref)) callbacksByOrder.set(row.order_ref, []);
    callbacksByOrder.get(row.order_ref).push(row);
  }
  const factsByOrder = new Map();
  for (const row of tables.supplier_facts) {
    if (!factsByOrder.has(row.order_ref)) factsByOrder.set(row.order_ref, []);
    factsByOrder.get(row.order_ref).push(row);
  }
  const repliesByOrder = new Map();
  for (const row of tables.buyer_replies) {
    if (!repliesByOrder.has(row.source_order)) repliesByOrder.set(row.source_order, []);
    repliesByOrder.get(row.source_order).push(row);
  }
  const quotasByItem = new Map();
  for (const row of tables.quotas) {
    if (!quotasByItem.has(row.item)) quotasByItem.set(row.item, []);
    quotasByItem.get(row.item).push(row);
  }

  return {
    tables,
    evidence: new Map(tables.evidence.map((row) => [row.id, row])),
    items,
    policies: new Map(tables.policy.map((row) => [row.channel_code, row])),
    transferPolicy: new Map(tables.transfer_policy.map((row) => [row.item, row])),
    offers,
    offerById: new Map(offers.map((row) => [row.id, row])),
    drafts: offers.filter((row) => row.publication === 'draft'),
    publishedByListing,
    windowsByListing,
    listingNames: [...new Set(offers.map((row) => row.listing))],
    callbacksByOrder,
    factsByOrder,
    repliesByOrder,
    quotasByItem,
    orderRefs: [...new Set(tables.order_callbacks.map((row) => row.order_ref))]
  };
}

/**
 * 单笔回调能落到哪些已发布版本：
 *   by_version —— 先看广告版本，没版本才退回实际下单时间；
 *   by_slot    —— 只看实际下单时间落在哪次操作窗口。
 */
function resolveCallbackOffers(snapshot, callback) {
  const policy = snapshot.policies.get(callback.channel_code);
  if (!policy) return { status: 'unknown', reason: `渠道 ${callback.channel_code} 没有登记契约` };
  const listingOffers = snapshot.publishedByListing.get(callback.listing) ?? [];
  if (!listingOffers.length) return { status: 'unknown', reason: `直播号 ${callback.listing} 没有已发布版本` };

  if (policy.kind === 'by_version') {
    if (callback.revision !== null && callback.revision !== undefined) {
      const match = listingOffers.filter((offer) => offer.revision === callback.revision);
      return match.length === 1
        ? { status: 'resolved', offers: match, by: 'version' }
        : { status: 'unknown', reason: `回调标明的版本 ${callback.revision} 无法唯一确定已发布货盘` };
    }
    const byTime = windowOffersAt(snapshot.windowsByListing.get(callback.listing) ?? [], toMs(callback.occurred_at));
    return byTime.length === 1
      ? { status: 'resolved', offers: byTime, by: 'time' }
      : { status: 'unknown', reason: '回调未带版本，发生时间也无法唯一确定货盘' };
  }

  if (policy.kind === 'by_slot') {
    const byTime = windowOffersAt(snapshot.windowsByListing.get(callback.listing) ?? [], toMs(callback.occurred_at));
    return byTime.length === 1
      ? { status: 'resolved', offers: byTime, by: 'time' }
      : { status: 'unknown', reason: '回调未带可用的实际下单时间，无法确定顾客看到的货盘' };
  }

  return { status: 'unknown', reason: `渠道契约 ${policy.kind} 无法识别` };
}

function resolveOrderCallbacks(snapshot, orderRef) {
  return (snapshot.callbacksByOrder.get(orderRef) ?? []).map((callback) => ({
    callback,
    resolution: resolveCallbackOffers(snapshot, callback)
  }));
}

function combinedUnits(entries) {
  // 同一订单若有多笔回调，按件号去重，避免同一件被算两次。
  const units = new Set();
  for (const { callback } of entries) for (const unit of unitList(callback)) units.add(unit);
  return units.size;
}

/**
 * 订单对实物批号的占用，不依赖"这版能否讲"，避免与容量核算互相递归。
 * 结果按批号给出可能/实际用货量，并按占用性质分桶：
 *   shipped 已发出 / committed 已定位待发 / pending 承诺待确认 / contested 退款不明 / released 已退款终止
 */
function orderReservation(snapshot, orderRef) {
  const callbacks = snapshot.callbacksByOrder.get(orderRef) ?? [];
  const facts = snapshot.factsByOrder.get(orderRef) ?? [];
  const resolutions = resolveOrderCallbacks(snapshot, orderRef);
  const credited = callbacks.filter((callback) => CALLBACK_KNOWN.has(callback.kind));
  const shippedFacts = facts.filter((fact) => fact.event === 'shipped' && fact.package_ref);
  const refunded = callbacks.some((callback) => callback.kind === 'refunded');
  const refundUnclearCallback = refunded
    ? null
    : callbacks.find((callback) =>
      ['refund_requested', 'refund_pending', 'refund_unknown', 'refund_unclear'].includes(callback.kind)
    ) ?? null;
  const unresolved = resolutions.filter(({ resolution }) => resolution.status !== 'resolved');
  const resolvedOffers = unique(resolutions.flatMap(({ resolution }) => (resolution.status === 'resolved' ? resolution.offers : [])));
  const units = combinedUnits(credited.map((callback) => ({ callback })));

  // 逐件记账：每个批号各自记住"已发出"还是"仅占用"。
  // 一个订单可能只发出了组合中的一项，其余项不能跟着算已发。
  const shippedItems = new Set(shippedFacts.map((fact) => fact.item));
  const quantities = new Map();
  const add = (itemId, count) => {
    if (!itemId || count <= 0) return;
    quantities.set(itemId, Math.max(quantities.get(itemId) ?? 0, count));
  };
  const heldOffers = refundUnclearCallback
    ? unique([
      ...resolvedOffers,
      ...unresolved.flatMap(({ callback }) => snapshot.publishedByListing.get(callback.listing) ?? [])
    ])
    : resolvedOffers;

  const reserved = [];
  if (!(refunded && !shippedFacts.length)) {
    for (const offer of heldOffers) {
      for (const itemId of offer.parcels) {
        if (shippedItems.has(itemId)) continue;
        add(itemId, units);
        reserved.push(itemId);
      }
    }
    for (const fact of shippedFacts) add(fact.item, fact.units);
  }

  const orderStatus = refunded && !shippedFacts.length
    ? 'released'
    : refundUnclearCallback
      ? 'contested'
      : unresolved.length
        ? 'pending'
        : resolutions.length
          ? 'committed'
          : 'pending';

  // 逐件状态：已发出的批号记 shipped，其余跟随订单整体判定（退款不明时记 contested）。
  const itemStatus = new Map();
  for (const itemId of quantities.keys()) {
    if (shippedItems.has(itemId)) itemStatus.set(itemId, 'shipped');
    else itemStatus.set(itemId, orderStatus);
  }

  return {
    orderRef,
    status: orderStatus,
    units,
    quantities,
    itemStatus,
    reserved,
    resolvedOffers,
    unresolved,
    replies: snapshot.repliesByOrder.get(orderRef) ?? [],
    shippedFacts,
    callbacks,
    refundUnclear: refundUnclearCallback
  };
}

// ---------------------------------------------------------------------------
// 实物批号占用与渠道份额（只依赖 orderReservation）
// ---------------------------------------------------------------------------

function itemUnits(snapshot, itemId, { excludeOrder = null } = {}) {
  const buckets = { shipped: 0, committed: 0, pending: 0, contested: 0 };
  const byOrder = [];
  for (const orderRef of snapshot.orderRefs) {
    if (orderRef === excludeOrder) continue;
    const reservation = orderReservation(snapshot, orderRef);
    const count = reservation.quantities.get(itemId) ?? 0;
    if (!count) continue;
    if (reservation.status === 'released' && !reservation.shippedFacts.length) continue;
    const status = reservation.itemStatus.get(itemId);
    buckets[status] = (buckets[status] ?? 0) + count;
    byOrder.push({ order_ref: orderRef, units: count, status });
  }
  const allocated = buckets.shipped + buckets.committed + buckets.pending + buckets.contested;
  const capacity = snapshot.items.get(itemId)?.capacity ?? 0;
  return {
    item: itemId,
    capacity,
    shipped: buckets.shipped,
    committed: buckets.committed,
    pending: buckets.pending,
    contested: buckets.contested,
    allocated,
    remaining: Math.max(0, capacity - allocated),
    by_order: byOrder
  };
}

/**
 * 渠道份额。transfer_after 之前不得调剂；同一货批调剂需要供方确认时，
 * 未确认的部分不能算作别家可用。没有订单事实时，全部份额仍在各渠道手中。
 * asOf 用于判断 transfer_after 是否已到；给出时额外返回当前可调剂的数量。
 */
function channelShares(snapshot, itemId, { asOf = null } = {}) {
  const quotas = snapshot.quotasByItem.get(itemId) ?? [];
  if (!quotas.length) return { item: itemId, requires_confirmation: false, shares: [] };
  const policy = snapshot.transferPolicy.get(itemId);
  const asOfMs = asOf === null ? null : toMs(asOf);
  const shares = quotas.map((quota) => {
    let committed = 0;
    for (const orderRef of snapshot.orderRefs) {
      const reservation = orderReservation(snapshot, orderRef);
      const callbacks = reservation.callbacks;
      if (!callbacks.length) continue;
      if (!callbacks.every((callback) => callback.channel_code === quota.channel_code)) continue;
      const status = reservation.itemStatus.get(itemId);
      if (!['committed', 'shipped'].includes(status)) continue;
      committed += reservation.quantities.get(itemId) ?? 0;
    }
    const transferMs = toMs(quota.transfer_after);
    const transferOpen = asOfMs !== null && transferMs !== null && asOfMs >= transferMs;
    const remaining = Math.max(0, quota.quota - committed);
    const row = {
      channel_code: quota.channel_code,
      quota: quota.quota,
      committed,
      remaining,
      transfer_after: quota.transfer_after
    };
    if (asOfMs !== null) {
      // 未到调剂时点的份额只能留给本渠道；到点后仍需供方确认的，先列为"待确认可调剂"。
      row.transfer_open = transferOpen;
      row.transferable = transferOpen ? (policy?.requires_confirmation ? 0 : remaining) : 0;
      row.transfer_pending_confirmation = transferOpen && policy?.requires_confirmation ? remaining : 0;
    }
    return row;
  });
  const available = itemUnits(snapshot, itemId).remaining;
  const result = {
    item: itemId,
    requires_confirmation: Boolean(policy?.requires_confirmation),
    remaining_total: available,
    shares
  };
  if (asOfMs !== null) {
    result.transferable_total = shares.reduce((sum, share) => sum + share.transferable, 0);
  }
  return result;
}

// ---------------------------------------------------------------------------
// 货盘陈述：声明与批号、材料、时段、容量逐项校验
// ---------------------------------------------------------------------------

function componentStatement(offer, index) {
  if (index === 0) {
    return {
      category: offer.stated.category,
      origin: offer.stated.origin,
      weight_g: offer.stated.weight_g
    };
  }
  if (index === offer.parcels.length - 1) return offer.tea_statement ?? null;
  return null;
}

function buildStatement(snapshot, offer, { checkCapacity = true } = {}) {
  const blocking = [];
  const warnings = [];
  const policy = snapshot.policies.get(offer.channel_code);

  if (offer.publication === 'draft') {
    blocking.push({ code: 'draft', message: '选品员尚未发布，主播暂不口播' });
  }
  if (!policy) blocking.push({ code: 'unknown_channel', message: `渠道 ${offer.channel_code} 没有登记契约` });
  if (!offer.dispatchDay) blocking.push({ code: 'missing_dispatch', message: '缺少约定发货日期，无法核对材料覆盖段' });

  const components = offer.parcels.map((parcelId, index) => {
    const parcel = snapshot.items.get(parcelId) ?? null;
    const statement = componentStatement(offer, index);
    const role = index === 0 ? 'main' : index === offer.parcels.length - 1 ? 'last' : 'middle';
    const problems = [];
    if (!parcel) {
      problems.push({ code: 'unknown_parcel', message: `批号 ${parcelId} 不在供货方记录中` });
    } else {
      if (!statement) {
        problems.push({ code: 'missing_statement', message: `组合第 ${index + 1} 项 ${parcelId} 没有口播声明` });
      } else {
        const labels = { category: '品类', origin: '产地', weight_g: '净重' };
        for (const field of ['category', 'origin', 'weight_g']) {
          if (statement[field] === null || statement[field] === undefined) {
            problems.push({ code: 'missing_statement', field, message: `${parcelId} 缺少口播${labels[field]}` });
          } else if (statement[field] !== parcel[field]) {
            problems.push({
              code: 'statement_mismatch',
              field,
              message: `口播${labels[field]} ${statement[field]} 与批号 ${parcelId} 的 ${parcel[field]} 不符`
            });
          }
        }
      }
      for (const evidenceId of parseCsv(parcel.evidence_ids)) {
        const proof = snapshot.evidence.get(evidenceId);
        if (!proof) {
          problems.push({ code: 'missing_evidence', message: `批号 ${parcelId} 引用的材料 ${evidenceId} 不存在` });
          continue;
        }
        if (proof.supplier !== parcel.supplier) {
          problems.push({ code: 'evidence_supplier', message: `材料 ${evidenceId} 由 ${proof.supplier} 提供，与 ${parcel.supplier} 不符` });
        }
        if (proof.category !== parcel.category || proof.origin !== parcel.origin || proof.weight_g !== parcel.weight_g) {
          problems.push({ code: 'evidence_mismatch', message: `材料 ${evidenceId} 的品类/产地/规格与批号 ${parcelId} 不一致` });
        }
        if (offer.dispatchDay && !overlapsDays(offer.dispatchDay, offer.dispatchDay, proof.cover_from, proof.cover_to)) {
          problems.push({
            code: 'evidence_cover',
            message: `材料 ${evidenceId} 只覆盖 ${proof.cover_from}~${proof.cover_to}，不含发货日 ${offer.dispatchDay}`
          });
        }
      }
    }
    const units = parcel ? itemUnits(snapshot, parcelId) : null;
    const capacityProblem = Boolean(parcel && units.remaining < 1);
    // 已发布版本已经播过，余量耗尽只作提醒；草稿必须是开播前可用状态。
    if (capacityProblem && checkCapacity) {
      const entry = { code: 'no_capacity', message: `批号 ${parcelId} 可承诺量已用尽（已占 ${units.allocated}/${units.capacity}）` };
      if (offer.publication === 'draft') blocking.push(entry);
      else warnings.push(entry);
    }
    return {
      parcel: parcelId,
      role,
      statement,
      expected: parcel ? { category: parcel.category, origin: parcel.origin, weight_g: parcel.weight_g } : null,
      evidence: parseCsv(parcel?.evidence_ids),
      capacity: units,
      usable: problems.length === 0 && !(capacityProblem && offer.publication === 'draft'),
      problems
    };
  });
  for (const component of components) blocking.push(...component.problems);

  if (policy?.kind === 'by_slot' && offer.fromMs === null) {
    warnings.push({ code: 'slot_untraceable', message: '该版没有开始时间，按实际下单时间识别承诺的渠道无法自动定位它' });
  }
  if (policy?.kind === 'by_version' && offer.fromMs === null) {
    warnings.push({ code: 'version_only_trace', message: '该版只凭广告版本识别，平台补传订单必须带版本' });
  }

  const state = blocking.length ? 'unavailable' : warnings.length ? 'paused' : 'available';  return {
    offer: offer.id,
    listing: offer.listing,
    revision: offer.revision,
    channel_code: offer.channel_code,
    publication: offer.publication,
    window: { from: offer.from, to: offer.to },
    dispatch_on: offer.dispatch_on,
    statements: components.map(({ parcel, role, statement, expected, evidence, capacity, usable }) => ({
      parcel, role, statement, expected, evidence, capacity, usable
    })),
    blocking,
    warnings,
    state,
    speakable: state === 'available'
  };
}

function statementOf(snapshot, offer, options) {
  return buildStatement(snapshot, offer, options);
}

// ---------------------------------------------------------------------------
// 订单判定
// ---------------------------------------------------------------------------

function finishOrder(base, status, extra = {}) {
  return { ...base, ...extra, status };
}

function evaluateOrder(snapshot, orderRef) {
  const reservation = orderReservation(snapshot, orderRef);
  const { callbacks, shippedFacts, replies } = reservation;
  const base = {
    order_ref: orderRef,
    channel_code: callbacks[0]?.channel_code ?? null,
    listing: callbacks[0]?.listing ?? null,
    units: reservation.units,
    promised: null,
    shipped_parcels: shippedFacts.map((fact) => ({
      item: fact.item,
      units: fact.units,
      package_ref: fact.package_ref,
      occurred_at: fact.occurred_at
    })),
    holds: [],
    actions: [],
    reasons: [],
    replies
  };

  if (!callbacks.length) {
    return finishOrder(base, 'pending', { reasons: ['没有收到该订单的渠道回调'] });
  }

  const refunded = callbacks.some((callback) => callback.kind === 'refunded');
  const refundUnclear = reservation.refundUnclear;

  if (refunded && !shippedFacts.length) {
    return finishOrder(base, 'cancelled', {
      reasons: ['退款已回执，承诺终止；这件货不再配给订单']
    });
  }

  // 已由供方发出的包件：事实优先，保留它真正引用的货盘与供货范围。
  if (shippedFacts.length) {
    const shippedItems = unique(shippedFacts.map((fact) => fact.item));
    const shippedSet = new Set(shippedItems);
    const resolvedOffers = reservation.resolvedOffers;
    const offer = resolvedOffers.find((candidate) => shippedItems.every((itemId) => candidate.parcels.includes(itemId))) ?? null;
    const uncovered = shippedItems.filter((itemId) => !offer || !offer.parcels.includes(itemId));
    const promised = offer
      ? { offer: offer.id, listing: offer.listing, revision: offer.revision, parcels: offer.parcels, source: 'published_offer' }
      : { parcels: shippedItems, source: 'supplier_fact' };
    const promisedItems = offer?.parcels ?? shippedItems;
    const notYetShipped = promisedItems.filter((itemId) => !shippedSet.has(itemId));
    return finishOrder(base, 'shipped', {
      promised,
      reasons: [
        ...(notYetShipped.length ? [`组合中 ${notYetShipped.join(',')} 尚未发出，仍按原承诺保留占用`] : []),
        ...(uncovered.length ? [`已发批号 ${uncovered.join(',')} 不属于任何已发布货盘，保留实际供货范围`] : []),
        ...(refundUnclear ? ['退款回执仍不明，已发包件不得重新配单'] : []),
        ...(refunded ? ['退款已回执，但包件已发出，实物按退货流程处理'] : [])
      ],
      actions: uncovered.length ? ['按实际供货范围向对应合作社追责，不要用别的供方已发部分抵扣'] : [],
      protected_shipments: true
    });
  }

  if (refundUnclear) {
    const known = reservation.resolvedOffers.length === 1 ? reservation.resolvedOffers[0] : null;
    return finishOrder(base, 'action_required', {
      promised: known
        ? { offer: known.id, listing: known.listing, revision: known.revision, parcels: known.parcels, source: 'callbacks_pending_refund' }
        : null,
      reasons: [`订单 ${orderRef} 的退款回执不明（${refundUnclear.id} / ${refundUnclear.kind}），核实前这件货不得再配给订单`],
      actions: ['向渠道取证退款是否完成；未完成前不得把同一件货再承诺出去'],
      holds: [{
        type: 'refund_hold',
        offer: known?.id ?? null,
        items: [...reservation.quantities.keys()],
        units: reservation.units,
        reason: '退款回执不明'
      }]
    });
  }

  if (reservation.unresolved.length) {
    const candidateOffers = unique(
      reservation.unresolved.flatMap(({ callback }) =>
        (snapshot.publishedByListing.get(callback.listing) ?? []).map((offer) => offer.id)
      )
    );
    const knownOffers = unique(reservation.resolvedOffers.map((offer) => offer.id));
    return finishOrder(base, 'pending', {
      promised: knownOffers.length ? { offers: knownOffers, source: 'resolved_callbacks' } : null,
      reasons: unique(reservation.unresolved.map(({ resolution }) => resolution.reason)),
      actions: [
        '向平台确认订单对应的广告版本或实际下单时间，确认前不发货',
        '保留可能已用货量，不得择一版本默认发货',
        ...replies.map((reply) => `买家已就 ${reply.offer} 答复 ${reply.reply}，暂不据此替代原承诺`)
      ],
      holds: candidateOffers.map((offerId) => ({
        type: 'possible',
        offer: offerId,
        units: reservation.units,
        reason: '承诺待确认，保留可能已用货量'
      }))
    });
  }

  // 同一订单的回调若指向不同承诺，渠道契约决定能否判定覆盖关系。
  const distinct = unique(reservation.resolvedOffers.map((offer) => offer.id));
  const policy = snapshot.policies.get(base.channel_code);
  if (distinct.length > 1 && policy?.kind !== 'by_version') {
    return finishOrder(base, 'action_required', {
      promised: { offers: distinct, source: 'conflicting_callbacks' },
      reasons: ['同一订单的回调指向不同承诺，渠道契约无法判定覆盖关系'],
      actions: ['向平台调取换约证据（新广告版本或重新下单记录），不要自动择一'],
      holds: distinct.map((offerId) => ({ type: 'possible', offer: offerId, units: reservation.units, reason: '承诺冲突' }))
    });
  }
  if (!distinct.length) {
    return finishOrder(base, 'pending', { reasons: ['回调没有对应任何已发布货盘'], actions: ['向平台确认该订单实际看到的货盘'] });
  }

  const selected = selectPromise(snapshot, reservation, distinct);
  const offer = snapshot.offerById.get(selected.offerId);
  const promised = { offer: offer.id, listing: offer.listing, revision: offer.revision, parcels: offer.parcels, source: selected.source };
  const hold = { type: 'reserved', offer: offer.id, units: reservation.units, reason: '按已验证承诺占用' };

  // 替代货须重新校验声明与供方能力。
  const statement = statementOf(snapshot, offer, { checkCapacity: false });
  if (statement.state === 'unavailable') {
    return finishOrder(base, 'action_required', {
      promised,
      holds: [hold],
      reasons: statement.blocking.map((entry) => entry.message),
      actions: ['该版声明或供货能力不成立：重新选货、重新校验后再改约，不得沿用旧声明']
    });
  }
  const capacity = itemUnits(snapshot, offer.mainParcel?.id, { excludeOrder: orderRef });
  if (reservation.units > capacity.remaining) {
    return finishOrder(base, 'action_required', {
      promised,
      holds: [hold],
      reasons: [`批号 ${offer.mainParcel?.id} 余量 ${capacity.remaining} 不足以覆盖订单 ${reservation.units} 件`],
      actions: ['由供方补货，或由渠道与买家另行改约']
    });
  }

  // 替代承诺必须由买家或平台按其渠道契约同意差别。
  const substitution = offer.id !== reservation.resolvedOffers[0]?.id;
  if (selected.reply) {
    if (selected.reply.reply === 'refused') {
      return finishOrder(base, 'awaiting_confirmation', {
        promised,
        holds: [hold],
        reasons: [`买家已拒绝替代承诺 ${offer.id}`],
        actions: ['请渠道退回或重新改约，不得按替代货直接发货']
      });
    }
    if (selected.reply.reply !== 'accepted') {
      return finishOrder(base, 'awaiting_confirmation', {
        promised,
        holds: [hold],
        reasons: [`买家对替代承诺 ${offer.id} 的答复无法识别：${selected.reply.reply}`],
        actions: ['向买家或渠道确认答复后再处理']
      });
    }
  } else if (substitution) {
    return finishOrder(base, 'awaiting_confirmation', {
      promised,
      holds: [hold],
      reasons: ['订单已落到替代承诺，但没有买家或平台的同意差别记录'],
      actions: ['请买家或平台按其渠道契约确认替代承诺']
    });
  }

  const waiting = snapshot.factsByOrder.get(orderRef)?.find((fact) => fact.event !== 'shipped');
  if (waiting) {
    return finishOrder(base, 'awaiting_confirmation', {
      promised,
      holds: [hold],
      reasons: [`供方状态 ${waiting.event}${waiting.package_ref ? `（${waiting.package_ref}）` : ''}，尚未接单发货`],
      actions: ['等供方确认发货能力后再确认订单']
    });
  }

  return finishOrder(base, 'confirmed', { promised, holds: [hold], reasons: ['承诺已确认，交仓库按货盘发货'] });
}

function selectPromise(snapshot, reservation, distinct) {
  const replies = reservation.replies ?? [];
  // 买家答复只对它真正对应的替代版本有效。被拒绝的版本不会因为答复而变成承诺。
  const accepted = replies.find((entry) => distinct.includes(entry.offer) && entry.reply === 'accepted');
  const refused = replies.find((entry) => distinct.includes(entry.offer) && entry.reply === 'refused');
  if (accepted) return { offerId: accepted.offer, source: 'buyer_reply', reply: accepted };
  if (refused) return { offerId: refused.offer, source: 'buyer_reply', reply: refused };
  const byVersion = reservation.callbacks
    .map((callback) => ({ callback, resolution: resolveCallbackOffers(snapshot, callback) }))
    .find(({ resolution }) => resolution.by === 'version');
  const offer = byVersion?.resolution.offers[0] ?? reservation.resolvedOffers[0];
  return { offerId: offer.id, source: byVersion ? 'ad_version' : 'order_time', reply: null };
}

// ---------------------------------------------------------------------------
// 对外视图
// ---------------------------------------------------------------------------

function orderSummary(order) {
  return {
    order_ref: order.order_ref,
    channel_code: order.channel_code,
    listing: order.listing,
    status: order.status,
    units: order.units,
    promised: order.promised,
    shipped_parcels: order.shipped_parcels,
    actions: order.actions,
    reasons: order.reasons
  };
}

function buildOperations(snapshot, { asOf = null } = {}) {
  const statements = snapshot.offers.map((offer) => statementOf(snapshot, offer));
  const orders = snapshot.orderRefs.map((orderRef) => evaluateOrder(snapshot, orderRef));

  const parcels = [...snapshot.items.keys()].map((itemId) => ({
    item: itemId,
    supplier: snapshot.items.get(itemId)?.supplier ?? null,
    origin: snapshot.items.get(itemId)?.origin ?? null,
    category: snapshot.items.get(itemId)?.category ?? null,
    ...itemUnits(snapshot, itemId),
    shares: channelShares(snapshot, itemId, { asOf }),
    affected_orders: orders
      .filter((order) => ['action_required', 'pending'].includes(order.status))
      .filter((order) => order.holds.some((hold) => {
        if (hold.type === 'reserved' || hold.type === 'possible') {
          return snapshot.offerById.get(hold.offer)?.parcels.includes(itemId);
        }
        return orderReservation(snapshot, order.order_ref).quantities.has(itemId);
      }))
      .map(orderSummary)
  }));

  const listings = snapshot.listingNames.map((listing) => {
    const versions = statements.filter((statement) => statement.listing === listing);
    const itemIds = unique(versions.flatMap((version) => snapshot.offerById.get(version.offer)?.parcels ?? []));
    const versionIds = new Set(versions.map((version) => version.offer));
    const relatedOrders = orders.filter((order) =>
      order.listing === listing || order.holds.some((hold) => hold.offer && versionIds.has(hold.offer))
    );
    return {
      listing,
      channels: unique(versions.map((version) => version.channel_code)),
      versions: versions.map((version) => ({
        offer: version.offer,
        revision: version.revision,
        channel_code: version.channel_code,
        publication: version.publication,
        state: version.state,
        speakable: version.speakable,
        why_not: version.blocking.map((entry) => entry.message)
      })),
      parcels: itemIds.map((itemId) => {
        const units = itemUnits(snapshot, itemId);
        return { item: itemId, ...units, shares: channelShares(snapshot, itemId, { asOf }) };
      }),
      compensation: relatedOrders
        .filter((order) => ['action_required', 'pending', 'awaiting_confirmation'].includes(order.status))
        .map((order) => ({
          order_ref: order.order_ref,
          status: order.status,
          units: order.units,
          channel_code: order.channel_code,
          buyer_side_may_need: order.promised?.offer ?? null,
          shipped_to_protect: order.shipped_parcels.map((parcel) => parcel.package_ref),
          who_settles_or_continues: order.status === 'pending'
            ? 'channel_confirm_promise'
            : order.status === 'awaiting_confirmation'
              ? 'buyer_or_platform_confirm_substitution'
              : 'responsible_supplier_or_channel',
          actions: order.actions
        })),
      settlement: relatedOrders
        .filter((order) => ['action_required', 'pending', 'awaiting_confirmation'].includes(order.status))
        .map((order) => ({
          order_ref: order.order_ref,
          channel_code: order.channel_code,
          mode: order.status === 'pending' ? 'hold_for_platform_evidence' : 'refund_or_resupply',
          keep_shipped: order.shipped_parcels.map((parcel) => parcel.package_ref)
        }))
    };
  });

  return { listings, parcels, orders: orders.map(orderSummary) };
}

function buildHostView(snapshot, { listing = null } = {}) {
  const statements = snapshot.offers
    .map((offer) => statementOf(snapshot, offer))
    .filter((statement) => listing === null || statement.listing === listing);
  return {
    speakable: statements.filter((statement) => statement.speakable).map((statement) => ({
      offer: statement.offer,
      listing: statement.listing,
      revision: statement.revision,
      channel_code: statement.channel_code,
      publication: statement.publication,
      window: statement.window,
      dispatch_on: statement.dispatch_on,
      say: statement.statements.map(({ parcel, role, statement: said }) => ({ parcel, role, say: said }))
    })),
    not_speakable: statements.filter((statement) => !statement.speakable).map((statement) => ({
      offer: statement.offer,
      listing: statement.listing,
      revision: statement.revision,
      channel_code: statement.channel_code,
      publication: statement.publication,
      state: statement.state,
      why: [...statement.blocking, ...statement.warnings].map((entry) => entry.message)
    }))
  };
}

function buildWarehouseView(snapshot, { packageRef = null } = {}) {
  return snapshot.orderRefs
    .map((orderRef) => evaluateOrder(snapshot, orderRef))
    .filter((order) =>
      order.status === 'confirmed' ||
      order.status === 'shipped' ||
      (packageRef !== null && order.shipped_parcels.some((parcel) => parcel.package_ref === packageRef))
    )
    .map((order) => {
      // 已发出的批号不再出现在待发清单里；仓库只办自己接到的发货。
      const shippedItems = new Set(order.shipped_parcels.map(({ item }) => item));
      const dispatch = ['confirmed', 'shipped'].includes(order.status)
        ? (order.promised?.parcels ?? []).filter((item) => !shippedItems.has(item)).map((item) => ({ item, units: order.units }))
        : [];
      return {
        order_ref: order.order_ref,
        channel_code: order.channel_code,
        status: order.status,
        promised_offer: order.promised?.offer ?? null,
        dispatch,
        shipped_parcels: order.shipped_parcels.map(({ item, units, package_ref }) => ({ item, units, package_ref })),
        reasons: order.reasons
      };
    });
}

/**
 * 供客服按一组承诺接单：给定渠道、直播号，以及广告版本或实际下单时间。
 * 证据不足时明确返回 unresolved，调用方应暂挂订单。
 */
function resolvePromise(snapshot, { channel_code, listing, revision = null, occurred_at = null } = {}) {
  const policy = snapshot.policies.get(channel_code);
  if (!policy) return { resolved: false, reason: `渠道 ${channel_code} 没有登记契约` };
  const offers = snapshot.publishedByListing.get(listing) ?? [];
  if (!offers.length) return { resolved: false, reason: `直播号 ${listing} 没有已发布版本` };

  let matches;
  let by;
  if (policy.kind === 'by_version' && revision !== null) {
    matches = offers.filter((offer) => offer.revision === revision);
    by = 'version';
  } else if (occurred_at !== null) {
    matches = windowOffersAt(snapshot.windowsByListing.get(listing) ?? [], toMs(occurred_at));
    by = 'time';
  } else {
    return {
      resolved: false,
      reason: policy.kind === 'by_version'
        ? '该渠道按广告版本识别承诺，需要版本或下单时间'
        : '该渠道按实际下单时间识别承诺，需要下单时间'
    };
  }
  if (matches.length !== 1) {
    return { resolved: false, reason: '证据不足以唯一确定顾客看到的承诺：暂挂订单并向平台确认' };
  }
  const offer = matches[0];
  const statement = statementOf(snapshot, offer, { checkCapacity: false });
  return {
    resolved: true,
    by,
    offer: offer.id,
    listing: offer.listing,
    revision: offer.revision,
    channel_code: offer.channel_code,
    window: { from: offer.from, to: offer.to },
    dispatch_on: offer.dispatch_on,
    say: statement.statements.map(({ parcel, role, statement: said }) => ({ parcel, role, say: said })),
    usable: statement.state === 'available',
    blocking: statement.blocking,
    warnings: statement.warnings,
    capacity: offer.parcels.map((itemId) => itemUnits(snapshot, itemId))
  };
}

// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------

class OfferError extends Error {
  constructor(status, code, message, details = []) {
    super(message);
    this.name = 'OfferError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function readSamples() {
  const base = new URL('../samples/', import.meta.url);
  const tables = emptyTables();
  await Promise.all(FEEDS.map(async (name) => {
    tables[name] = JSON.parse(await readFile(new URL(`${name}.json`, base), 'utf8'));
  }));
  return tables;
}

function serviceFor(tables) {
  let snapshot = buildSnapshot(tables);
  return {
    snapshot() {
      return snapshot;
    },
    /** 换一份资料（例如补收到平台回调）后重建索引。 */
    reload(nextTables) {
      snapshot = buildSnapshot(nextTables);
      return snapshot;
    },
    statements() {
      return snapshot.offers.map((offer) => statementOf(snapshot, offer));
    },
    orders() {
      return snapshot.orderRefs.map((orderRef) => evaluateOrder(snapshot, orderRef));
    },
    order(orderRef) {
      const reservation = orderReservation(snapshot, orderRef);
      if (!reservation.callbacks.length && !reservation.shippedFacts.length) {
        throw new OfferError(404, 'UNKNOWN_ORDER', `订单 ${orderRef} 不在已收回调中`);
      }
      return evaluateOrder(snapshot, orderRef);
    },
    resolvePromise(input) {
      return resolvePromise(snapshot, input);
    },
    operations(options) {
      return buildOperations(snapshot, options);
    },
    host(options) {
      return buildHostView(snapshot, options);
    },
    warehouse(options) {
      return buildWarehouseView(snapshot, options);
    },
    item(itemId, { asOf = null } = {}) {
      if (!snapshot.items.has(itemId)) throw new OfferError(404, 'UNKNOWN_ITEM', `批号 ${itemId} 不存在`);
      return { ...itemUnits(snapshot, itemId), shares: channelShares(snapshot, itemId, { asOf }) };
    }
  };
}

export function createOfferService(tables = emptyTables()) {
  return serviceFor(tables);
}

export async function createSampleOfferService() {
  return serviceFor(await readSamples());
}

export { readSamples, OfferError, FEEDS, buildSnapshot, itemUnits, channelShares, evaluateOrder };
