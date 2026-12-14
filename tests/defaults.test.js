const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { createApp } = require("../src/app");

const { createPeerLimiter } = require("../src/gateway/rateLimit");

test("a scoped IPv6 peer shares a canonical bucket across address spellings", () => {
  const limit = createPeerLimiter({ max: 1 });
  const res = { setHeader() {}, status: code => ({ json: () => code }) };
  const call = ip => {
    let accepted = false;
    const failure = limit({ ip, socket: { remoteAddress: ip } }, res, () => { accepted = true; });
    return accepted ? 200 : failure;
  };
  assert.equal(call("fe80::1%eth0"), 200);
  assert.equal(call("fe80:0:0:0:0:0:0:1%eth0"), 429);
  assert.equal(call("fe80::2%eth0"), 200);
});

const app = (options = {}) => createApp({ gateway: null, logger: () => {}, ...options });
test("no configuration means no demo, docs or cross-origin access", async () => {
  const keys = ["GATEWAY_DEMO_ENABLED", "NODE_ENV"];
  const original = keys.map(key => process.env[key]);
  try {
    for (const key of keys) delete process.env[key];
    const closed = app();
    for (const path of ["/api/leads", "/docs/"]) {
      const result = await request(closed).get(path).set("Origin", "https://client.example");
      assert.equal(result.status, 404);
      assert.equal(result.headers["access-control-allow-origin"], undefined);
    }
    assert.equal((await request(closed).get("/health")).status, 200);
    process.env.NODE_ENV = "production";
    process.env.GATEWAY_DEMO_ENABLED = "true";
    assert.equal((await request(app()).get("/api/leads")).status, 404);
  } finally {
    keys.forEach((key, i) => {
      if (original[i] === undefined) delete process.env[key];
      else process.env[key] = original[i];
    });
  }
});

test("demo CORS requires a single matching origin", async () => {
  const origin = "https://client.example";
  const get = api => request(api).get("/api/leads").set("Origin", origin);
  assert.equal((await get(app({ demo: true, demoOrigin: "" }))).headers["access-control-allow-origin"], undefined);
  assert.equal((await get(app({ demo: true, demoOrigin: "https://other.example" }))).headers["access-control-allow-origin"], undefined);
  assert.equal((await get(app({ demo: true, demoOrigin: origin }))).headers["access-control-allow-origin"], origin);
  assert.throws(() => app({ demo: true, demoOrigin: "*" }));
});

test("peer cap separates clients only at explicitly trusted ingress", async () => {
  const unused = () => assert.fail("authentication must run before adapters");
  const opts = { gateway: { peerLimit: { max: 1 }, clients: [],
    sourceAdapter: { getAccount: unused, getLead: unused, deleteLead: unused },
    deliveryAdapter: { send: unused }
  } };
  const call = (api, forwarded) => request(api).get("/gateway/v1/").set("X-Forwarded-For", forwarded);
  for (const bad of ["true", "1", "0.0.0.0/0", "127.0.0.1,"]) {
    assert.throws(() => app({ proxies: bad }), /exact proxy/);
  }
  const direct = app({ ...opts, proxies: "" });
  assert.equal((await call(direct, "192.0.2.1")).status, 401);
  assert.equal((await call(direct, "192.0.2.2")).status, 429);
  const proxied = app({ ...opts, proxies: "127.0.0.1, ::1" });
  assert.equal((await call(proxied, "192.0.2.1")).status, 401);
  assert.equal((await call(proxied, "192.0.2.2")).status, 401);
  assert.equal((await call(proxied, "192.0.2.3, 192.0.2.1")).status, 429);
  assert.equal((await call(proxied, "unknown")).status, 401);
  assert.equal((await call(proxied, "another")).status, 429);
});
