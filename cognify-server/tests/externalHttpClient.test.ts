import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { externalHttpClient, isPublicAddress } from "../src/config/externalHttpClient";

describe("isPublicAddress", () => {
  it("rejects loopback, private, link-local and tunnelled addresses", () => {
    for (const address of [
      "127.0.0.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
      "169.254.169.254", "100.100.100.200", "168.63.129.16", "224.0.0.1", "255.255.255.255",
      "::", "::1", "::ffff:127.0.0.1", "::ffff:a9fe:a9fe", "fc00::1", "fd00:ec2::254", "fe80::1",
      "64:ff9b::7f00:1", "2002:7f00:1::", "not-an-ip",
    ]) {
      assert.equal(isPublicAddress(address), false, address);
    }
  });

  it("accepts public addresses", () => {
    for (const address of ["8.8.8.8", "172.32.0.1", "192.169.0.1", "2606:4700:4700::1111"]) {
      assert.equal(isPublicAddress(address), true, address);
    }
  });
});

describe("externalHttpClient", () => {
  const hits: string[] = [];
  const servers: http.Server[] = [];
  let open = 0; // reachable when allowlisted
  let internal = 0; // never allowlisted

  const listen = async (handler: http.RequestListener) => {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return (server.address() as AddressInfo).port;
  };

  before(async () => {
    internal = await listen((req, res) => {
      hits.push(`internal ${req.url}`);
      res.end("secret");
    });
    open = await listen((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: `http://127.0.0.1:${internal}/from-redirect` });
        return res.end();
      }
      res.end("ok");
    });
  });

  afterEach(() => {
    delete process.env.HTTP_NODE_ALLOWED_HOSTS;
    hits.length = 0;
  });

  after(() => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  });

  const blocked = /Blocked request to non-public address/;

  it("blocks IP literals, including alternative spellings", async () => {
    for (const host of ["127.0.0.1", "2130706433", "0x7f.1", "[::1]", "[::ffff:127.0.0.1]"]) {
      await assert.rejects(externalHttpClient.get(`http://${host}:${internal}/`), blocked, host);
    }
    await assert.rejects(externalHttpClient.get("https://169.254.169.254/latest/meta-data/"), blocked);
    assert.deepEqual(hits, []);
  });

  it("blocks host names that resolve to a private address", async () => {
    await assert.rejects(externalHttpClient.get(`http://localhost:${internal}/`), blocked);
    await assert.rejects(externalHttpClient.get(`https://localhost:${internal}/`), blocked);
    assert.deepEqual(hits, []);
  });

  it("rejects other protocols", async () => {
    await assert.rejects(externalHttpClient.get("data:text/plain,hi"), /only supports http and https/);
    await assert.rejects(externalHttpClient.get("file:///etc/passwd"), /only supports http and https/);
  });

  it("allows listed hosts, by name or by host:port", async () => {
    process.env.HTTP_NODE_ALLOWED_HOSTS = `localhost, 127.0.0.1:${open}`;
    assert.equal((await externalHttpClient.get(`http://127.0.0.1:${open}/`)).data, "ok");
    assert.equal((await externalHttpClient.get(`http://localhost:${internal}/`)).data, "secret");
    await assert.rejects(externalHttpClient.get(`http://127.0.0.1:${internal}/`), blocked);
  });

  it("checks redirect targets", async () => {
    process.env.HTTP_NODE_ALLOWED_HOSTS = `127.0.0.1:${open}`;
    await assert.rejects(externalHttpClient.get(`http://127.0.0.1:${open}/redirect`), blocked);
    assert.deepEqual(hits, []);
  });
});
