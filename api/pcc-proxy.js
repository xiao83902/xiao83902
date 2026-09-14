const { Readable } = require("node:stream");

const TARGET_ORIGIN = "http://pcc.83582994.i234.me";
const CDN_CACHE_CONTROL = "max-age=300, stale-while-revalidate=86400";
const UPSTREAM_TIMEOUT_MS = 55_000;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);

function buildTargetUrl(requestUrl) {
  const url = new URL(requestUrl, "http://localhost");
  const path = normalizePath(url.searchParams.get("path") || "");
  url.searchParams.delete("path");
  const target = new URL(path, TARGET_ORIGIN);
  target.search = url.searchParams.toString();
  return target;
}

function normalizePath(path) {
  if (!path || path === "/") return "/";
  return path.startsWith("/") ? path : `/${path}`;
}

function proxyHeaders(headers) {
  const next = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!HOP_BY_HOP_HEADERS.has(lower) && lower !== "host") next[key] = value;
  }
  next["accept-encoding"] = "identity";
  return next;
}

function setResponseHeaders(res, headers) {
  headers.forEach((value, key) => {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) res.setHeader(key, value);
  });
}

function setCacheHeaders(req, res, status, target) {
  const dynamic = target.pathname.startsWith("/api/") || target.pathname === "/healthz";
  if (dynamic) {
    res.setHeader("CDN-Cache-Control", "no-store");
    return;
  }
  if ((req.method === "GET" || req.method === "HEAD") && status === 200 && !target.pathname.endsWith(".html") && target.pathname !== "/") {
    res.setHeader("CDN-Cache-Control", CDN_CACHE_CONTROL);
    res.setHeader("Vercel-Cache-Tag", "pcc-static");
  }
}

async function readRequestBody(req) {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function pipeResponse(upstream, res) {
  if (!upstream.body) {
    res.end();
    return;
  }
  await new Promise((resolve, reject) => {
    const stream = Readable.fromWeb(upstream.body);
    stream.once("error", reject);
    res.once("finish", resolve);
    res.once("close", resolve);
    stream.pipe(res);
  });
}

module.exports = async function handler(req, res) {
  try {
    const target = buildTargetUrl(req.url);
    const originStartedAt = performance.now();
    const upstream = await fetch(target, {
      method: req.method,
      headers: proxyHeaders(req.headers),
      body: await readRequestBody(req),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
    const originDuration = performance.now() - originStartedAt;

    res.statusCode = upstream.status;
    res.setHeader("Server-Timing", `pcc-origin;dur=${originDuration.toFixed(1)}`);
    setResponseHeaders(res, upstream.headers);
    setCacheHeaders(req, res, upstream.status, target);

    if (req.method === "HEAD") {
      res.end();
      return;
    }
    await pipeResponse(upstream, res);
  } catch {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.statusCode = 502;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("PCC proxy failed: upstream service unavailable");
  }
};
