/**
 * Zero-buffering local transparent HTTP/HTTPS proxy for @local/dsh-wire-sanitizer.
 *
 * Rewrites matching Anthropic `/messages` and OpenAI `/chat/completions`
 * JSON request bodies on the fly, streams SSE responses straight through
 * without buffering, propagates client aborts upstream, and never logs headers,
 * API keys, or message contents.
 */

import http from 'node:http'
import https from 'node:https'
import { detectProtocol, emptyStats, rewriteRequestBody } from './rewrite.js'

const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024 * 1024

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
])

function filterHeaders(rawHeaders, { dropHost = false, dropLength = false } = {}) {
  const out = {}
  const connectionTokens = new Set()
  const conn = rawHeaders.connection
  if (typeof conn === 'string') {
    for (const part of conn.split(',')) {
      const token = part.trim().toLowerCase()
      if (token) connectionTokens.add(token)
    }
  }
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue
    if (dropHost && lower === 'host') continue
    if (dropLength && lower === 'content-length') continue
    out[lower] = value
  }
  return out
}

function joinUpstreamPath(basePath, reqUrl) {
  const raw = typeof reqUrl === 'string' && reqUrl.length > 0 ? reqUrl : '/'
  const qIndex = raw.indexOf('?')
  const pathname = qIndex === -1 ? raw : raw.slice(0, qIndex)
  const search = qIndex === -1 ? '' : raw.slice(qIndex)
  const base = (basePath || '').replace(/\/+$/, '')
  const rel = pathname.startsWith('/') ? pathname : `/${pathname}`
  const combined = `${base}${rel}`.replace(/\/{2,}/g, '/')
  return `${combined || '/'}${search}`
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        const err = new Error(`request body exceeded ${maxBytes} bytes`)
        err.code = 'PAYLOAD_TOO_LARGE'
        reject(err)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

function sendJson(res, status, payload) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
  })
  res.end(body)
}

function addStats(totals, delta) {
  for (const key of Object.keys(totals)) {
    totals[key] += delta[key] || 0
  }
}

/**
 * Create and start the local wire-sanitizing proxy.
 */
export async function createWireSanitizerProxy(options = {}) {
  const {
    upstream,
    host = '127.0.0.1',
    port = 18789,
    maxRequestBytes = DEFAULT_MAX_REQUEST_BYTES,
    rewriteOptions = {},
    onStats,
    onError,
  } = options

  let parsedUpstream
  try {
    parsedUpstream = new URL(upstream)
  } catch {
    throw new Error(`Invalid upstream URL: ${String(upstream || '(empty)')}`)
  }
  if (parsedUpstream.protocol !== 'http:' && parsedUpstream.protocol !== 'https:') {
    throw new Error(`Unsupported upstream protocol: ${parsedUpstream.protocol}`)
  }

  const transport = parsedUpstream.protocol === 'https:' ? https : http
  const totals = { requests: 0, rewrittenRequests: 0, ...emptyStats() }

  function resolveRewriteOptions() {
    return typeof rewriteOptions === 'function' ? rewriteOptions() : rewriteOptions
  }

  function handleRequest(req, res) {
    const reqUrl = req.url || '/'
    const pathname = reqUrl.split('?')[0]

    if (req.method === 'GET' && pathname === '/__dws/health') {
      sendJson(res, 200, {
        ok: true,
        upstream: parsedUpstream.origin,
        stats: { ...totals },
      })
      return
    }

    const protocol = req.method === 'POST' ? detectProtocol(reqUrl) : null
    if (!protocol) {
      forwardStream(req, res, reqUrl)
      return
    }

    handleRewriteRequest(req, res, reqUrl).catch((err) => {
      if (err?.code === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { error: { type: 'payload_too_large', message: err.message } })
        return
      }
      if (typeof onError === 'function') onError(err)
      sendJson(res, 502, { error: { type: 'proxy_error', message: err?.message || 'proxy error' } })
    })
  }

  function buildUpstreamOptions(req, reqUrl, headers) {
    const targetPath = joinUpstreamPath(parsedUpstream.pathname, reqUrl)
    return {
      protocol: parsedUpstream.protocol,
      hostname: parsedUpstream.hostname,
      port: parsedUpstream.port || (parsedUpstream.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: targetPath,
      headers: {
        ...headers,
        host: parsedUpstream.host,
      },
    }
  }

  function pipeUpstreamResponse(req, res, upstreamReq) {
    const abortUpstream = () => {
      if (!res.writableEnded) upstreamReq.destroy()
    }
    res.on('close', abortUpstream)
    req.on('aborted', abortUpstream)

    upstreamReq.on('response', (upstreamRes) => {
      const fwdHeaders = filterHeaders(upstreamRes.headers)
      if (!res.headersSent) {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage, fwdHeaders)
      }
      upstreamRes.on('error', (err) => {
        if (typeof onError === 'function') onError(err)
        res.destroy(err)
      })
      upstreamRes.pipe(res)
    })

    upstreamReq.on('error', (err) => {
      if (req.aborted || res.writableEnded || res.destroyed) return
      if (typeof onError === 'function') onError(err)
      sendJson(res, 502, { error: { type: 'upstream_error', message: err?.message || 'upstream error' } })
    })
  }

  function forwardStream(req, res, reqUrl) {
    const headers = filterHeaders(req.headers, { dropHost: true })
    const upstreamReq = transport.request(buildUpstreamOptions(req, reqUrl, headers))
    pipeUpstreamResponse(req, res, upstreamReq)
    req.pipe(upstreamReq)
  }

  async function handleRewriteRequest(req, res, reqUrl) {
    const rawBuf = await readBody(req, maxRequestBytes)
    if (res.destroyed) return

    let outBuf = rawBuf
    let result = { protocol: null, changed: false, stats: emptyStats() }

    try {
      const parsed = JSON.parse(rawBuf.toString('utf8'))
      const liveOpts = resolveRewriteOptions()
      result = rewriteRequestBody(reqUrl, parsed, liveOpts)
      if (result.changed) {
        outBuf = Buffer.from(JSON.stringify(result.body), 'utf8')
      }
    } catch {
      // Malformed JSON: forward raw bytes untouched rather than failing the request.
    }

    totals.requests++
    if (result.changed) totals.rewrittenRequests++
    addStats(totals, result.stats)

    if (typeof onStats === 'function' && result.protocol) {
      onStats({
        protocol: result.protocol,
        path: reqUrl.split('?')[0],
        changed: result.changed,
        stats: result.stats,
        requestBytes: rawBuf.length,
        rewrittenBytes: outBuf.length,
      })
    }

    const headers = filterHeaders(req.headers, { dropHost: true, dropLength: true })
    headers['content-length'] = String(outBuf.length)

    const upstreamReq = transport.request(buildUpstreamOptions(req, reqUrl, headers))
    pipeUpstreamResponse(req, res, upstreamReq)
    upstreamReq.end(outBuf)
  }

  const server = http.createServer(handleRequest)
  server.requestTimeout = 0
  server.timeout = 0
  server.keepAliveTimeout = 0
  server.headersTimeout = 0

  await new Promise((resolve, reject) => {
    const onListenError = (err) => reject(err)
    server.once('error', onListenError)
    server.listen(port, host, () => {
      server.removeListener('error', onListenError)
      resolve()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const url = `http://${host}:${actualPort}`

  let closed = false
  function close() {
    if (closed) return Promise.resolve()
    closed = true
    return new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  }

  return {
    server,
    url,
    host,
    port: actualPort,
    upstream: parsedUpstream.origin,
    getStats: () => ({ ...totals }),
    close,
  }
}

const DEFAULT_EADDRINUSE_RETRY_DELAYS_MS = [500, 1500, 3000]

function waitAbortable(ms, shouldAbort) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(!shouldAbort())
    }, ms)
    timer.unref?.()
    if (shouldAbort()) {
      clearTimeout(timer)
      resolve(false)
    }
  })
}

/**
 * Start the proxy with bounded backoff retries on `EADDRINUSE` so brief port
 * handoffs (for example CLI-to-plugin cutover or rapid restart) recover cleanly.
 * Returns `null` if aborted via `isDisposed()`.
 */
export async function startWireSanitizerProxyWithRetry(options = {}, control = {}) {
  const retryDelaysMs = Array.isArray(control.retryDelaysMs)
    ? control.retryDelaysMs
    : DEFAULT_EADDRINUSE_RETRY_DELAYS_MS
  const isDisposed = typeof control.isDisposed === 'function' ? control.isDisposed : () => false
  const onRetry = typeof control.onRetry === 'function' ? control.onRetry : undefined
  const startFn = typeof control.startFn === 'function' ? control.startFn : createWireSanitizerProxy

  const maxRetries = retryDelaysMs.length
  for (let attempt = 0; ; attempt++) {
    if (isDisposed()) return null
    try {
      const proxy = await startFn(options)
      if (isDisposed()) {
        await proxy.close()
        return null
      }
      return proxy
    } catch (err) {
      if (isDisposed()) return null
      if (err?.code === 'EADDRINUSE' && attempt < maxRetries) {
        const delayMs = retryDelaysMs[attempt]
        onRetry?.({ err, attempt: attempt + 1, maxRetries, delayMs })
        const keepGoing = await waitAbortable(delayMs, isDisposed)
        if (!keepGoing) return null
        continue
      }
      throw err
    }
  }
}
