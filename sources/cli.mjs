#!/usr/bin/env node
/**
 * 启动货盘承诺服务。
 *
 *   node sources/cli.mjs              使用 samples 资料，监听 8050
 *   PORT=9000 node sources/cli.mjs    指定端口
 */
import { createOfferServer } from './app.mjs';

const port = Number(process.env.PORT ?? 8050);
const host = process.env.HOST ?? '127.0.0.1';
const server = await createOfferServer();
server.listen(port, host, () => {
  console.log(`货盘承诺服务已启动 http://${host}:${server.address().port}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
