/**
 * 货盘承诺服务的 HTTP 入口。
 *
 *   GET  /health
 *   GET  /offers                              每一版货盘的陈述与停用原因
 *   GET  /offers/:offer                       某一版货盘的陈述
 *   GET  /orders                              全部订单判定
 *   GET  /orders/:orderRef                    单个订单判定
 *   POST /promises/resolve                    按渠道契约判断一组订单证据落在哪一版承诺
 *   GET  /operations                           跨渠道组合货盘的真实余量与补偿/结算
 *   GET  /views/host?listing=K-11             主播：可讲的承诺 + 暂不启用原因
 *   GET  /views/warehouse?package=PT44        仓库：只显示可办理的发货
 *   GET  /items/:item                         单批号占用与渠道份额
 *   GET  /snapshot                            当前索引摘要（不含原始业务内容）
 */
import { createServer } from 'node:http';

import { createOfferService, createSampleOfferService, OfferError } from './offer-service.mjs';

function send(response, status, body) {
  const text = JSON.stringify(body, null, 2);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  });
  response.end(text);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new OfferError(413, 'BODY_TOO_LARGE', '请求体超过 1MB');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new OfferError(400, 'BAD_JSON', '请求体不是合法 JSON');
  }
}

function query(request) {
  return new URL(request.url, 'http://localhost').searchParams;
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new OfferError(400, 'BAD_REQUEST', `缺少字段 ${field}`);
  }
  return value;
}

const ROUTES = [
  { test: (path) => path === '/health', methods: ['GET'] },
  { test: (path) => path === '/snapshot', methods: ['GET'] },
  { test: (path) => path === '/offers', methods: ['GET'] },
  { test: (path) => path.startsWith('/offers/'), methods: ['GET'] },
  { test: (path) => path === '/orders', methods: ['GET'] },
  { test: (path) => path.startsWith('/orders/'), methods: ['GET'] },
  { test: (path) => path === '/promises/resolve', methods: ['POST'] },
  { test: (path) => path === '/operations', methods: ['GET'] },
  { test: (path) => path === '/views/host', methods: ['GET'] },
  { test: (path) => path === '/views/warehouse', methods: ['GET'] },
  { test: (path) => path.startsWith('/items/'), methods: ['GET'] }
];

export function createApp(service) {
  return async function handle(request, response) {
    const url = new URL(request.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const params = url.searchParams;
    const known = ROUTES.some((route) => route.test(path));
    try {
      if (!known) throw new OfferError(404, 'NOT_FOUND', '没有这个接口');
      // 已知路由只接受该路由声明的方法；未知路由在上一步已按 404 处理。
      if (!ROUTES.some((route) => route.test(path) && route.methods.includes(request.method))) {
        response.setHeader('allow', ROUTES.filter((route) => route.test(path)).flatMap((route) => route.methods).join(', '));
        throw new OfferError(405, 'METHOD_NOT_ALLOWED', '该接口不接受此方法');
      }

      if (path === '/health') {
        if (request.method !== 'GET') throw new OfferError(405, 'METHOD_NOT_ALLOWED', '健康检查只接受 GET');
        return send(response, 200, { ok: true });
      }

      if (path === '/snapshot' && request.method === 'GET') {
        const snapshot = service.snapshot();
        return send(response, 200, {
          offers: snapshot.offers.length,
          published: snapshot.offers.filter((offer) => offer.publication === 'published').length,
          drafts: snapshot.drafts.length,
          listings: [...snapshot.listingNames],
          orders: new Set(snapshot.callbacks.map((row) => row.order_ref)).size
        });
      }

      if (path === '/offers' && request.method === 'GET') {
        return send(response, 200, service.statements());
      }

      if (path.startsWith('/offers/')) {
        const offerId = decodeURIComponent(path.slice('/offers/'.length));
        const found = service.statements().find((row) => row.offer === offerId);
        if (!found) throw new OfferError(404, 'UNKNOWN_OFFER', `货盘版本 ${offerId} 不存在`);
        return send(response, 200, found);
      }

      if (path === '/orders' && request.method === 'GET') {
        return send(response, 200, service.orders());
      }

      if (path.startsWith('/orders/')) {
        const orderRef = decodeURIComponent(path.slice('/orders/'.length));
        return send(response, 200, service.order(orderRef));
      }

      if (path === '/promises/resolve' && request.method === 'POST') {
        const body = await readJson(request);
        const result = service.resolvePromise({
          channel_code: requireString(body.channel_code, 'channel_code'),
          listing: requireString(body.listing, 'listing'),
          revision: body.revision ?? null,
          occurred_at: body.occurred_at ?? null
        });
        return send(response, 200, result);
      }

      if (path === '/operations' && request.method === 'GET') {
        return send(response, 200, service.operations({ asOf: params.get('as_of') || null }));
      }

      if (path === '/views/host' && request.method === 'GET') {
        return send(response, 200, service.host({ listing: params.get('listing') || null }));
      }

      if (path === '/views/warehouse' && request.method === 'GET') {
        return send(response, 200, service.warehouse({ packageRef: params.get('package') || null }));
      }

      if (path.startsWith('/items/')) {
        return send(response, 200, service.item(decodeURIComponent(path.slice('/items/'.length)), {
          asOf: params.get('as_of') || null
        }));
      }

      throw new OfferError(404, 'NOT_FOUND', '没有这个接口');
    } catch (error) {
      if (error instanceof OfferError) {
        return send(response, error.status, { error: error.code, message: error.message, details: error.details });
      }
      // 资料结构错误（SCHEMA）在启动/重载时抛出；其余按内部错误处理。
      return send(response, 500, { error: error.code ?? 'INTERNAL', message: error.message });
    }
  };
}

export async function createOfferServer({ tables = null } = {}) {
  const service = tables ? createOfferService(tables) : await createSampleOfferService();
  const server = createServer(createApp(service));
  server.service = service;
  return server;
}
