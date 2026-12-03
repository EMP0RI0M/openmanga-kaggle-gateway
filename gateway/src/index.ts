import { loadConfig } from "./config.ts";
import { createGatewayContext, createGatewayHandler } from "./server.ts";

const config = loadConfig();
const ctx = createGatewayContext(config);
const handler = createGatewayHandler(ctx);

const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  fetch: handler,
  idleTimeout: 255,
});

console.log(
  JSON.stringify({
    msg: "OpenManga Model Gateway listening",
    url: `http://${server.hostname}:${server.port}`,
    strataBaseUrl: config.strataBaseUrl,
    kokoroUrl: config.kokoroUrl,
    kaggleConfigured: ctx.kaggle.configured,
  }),
);
