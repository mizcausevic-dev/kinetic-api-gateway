const { isIP } = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const helmet = require("helmet");
const swaggerUi = require("swagger-ui-express");
const yaml = require("js-yaml");
const healthRouter = require("./routes/health");
const leadsRouter = require("./routes/leads");
const accountsRouter = require("./routes/accounts");
const campaignsRouter = require("./routes/campaigns");
const scoreRouter = require("./routes/score");
const { errorHandler } = require("./middleware/errorHandler");
const { requestLog } = require("./middleware/requestLog");
const { createGatewayRouter } = require("./gateway/router");
const { createPeerLimiter } = require("./gateway/rateLimit");
const { loadGatewayFromEnv } = require("./gateway/config");

dotenv.config();

const docsPath = path.join(__dirname, "..", "docs", "openapi.yaml");
const openApiDocument = yaml.load(fs.readFileSync(docsPath, "utf8"));

function trustedProxies(raw) {
  if (!raw) return false;
  const addresses = raw.split(",").map(value => value.trim());
  if (addresses.some(ip => !isIP(ip) || ip.includes("%"))) {
    throw new Error("GATEWAY_TRUSTED_PROXIES must list exact proxy IP addresses");
  }
  return addresses;
}

function createApp({
  gateway = loadGatewayFromEnv(), logger = gateway?.logger || console,
  demo = process.env.GATEWAY_DEMO_ENABLED === "true",
  demoOrigin = process.env.GATEWAY_DEMO_ORIGIN,
  proxies = process.env.GATEWAY_TRUSTED_PROXIES
} = {}) {
  const app = express();
  app.locals.serviceName = process.env.SERVICE_NAME || "Kinetic API Gateway";

  app.disable("x-powered-by");
  app.set("trust proxy", trustedProxies(proxies));
  app.use(helmet());
  app.use(requestLog({ logger }));
  app.use("/health", healthRouter);
  app.use("/gateway/v1", createPeerLimiter(gateway?.peerLimit));
  if (demo === true && process.env.NODE_ENV !== "production") {
    if (demoOrigin) {
      const url = new URL(demoOrigin);
      if (!["https:", "http:"].includes(url.protocol) || url.origin !== demoOrigin || url.host.includes("*")) {
        throw new Error("GATEWAY_DEMO_ORIGIN must be a single canonical HTTP(S) origin");
      }
      app.use("/api", cors({ origin: [demoOrigin] }));
    }
    app.use("/docs", swaggerUi.serve, swaggerUi.setup(openApiDocument));
    app.use("/api", express.json({ limit: "16kb" }));
    app.use("/api/leads", leadsRouter);
    app.use("/api/accounts", accountsRouter);
    app.use("/api/campaigns", campaignsRouter);
    app.use("/api/score", scoreRouter);
  }
  if (gateway) {
    app.use("/gateway/v1", createGatewayRouter(gateway));
  } else {
    app.use("/gateway/v1", (req, res) => res.status(503).json({
      error: { code: "gateway_disabled", message: "The protected gateway is not configured." }
    }));
  }

  app.use((req, res, next) => {
    const error = new Error("Route was not found.");
    error.statusCode = 404;
    next(error);
  });

  app.use(errorHandler);
  return app;
}

const app = createApp();
module.exports = app;
module.exports.createApp = createApp;
