"use strict";

const crypto = require("node:crypto");
const { MongoClient } = require("mongodb");
const { StorageError } = require("./jsonFileRepository");

const LIMITS = Object.freeze({ requests: 5000, pages: 2000, security: 1000, sessions: 1000 });
const MAX_SESSION_EVENTS = 200;
const SECURITY_TYPES = new Set(["unauthorized", "forbidden", "not_found", "rate_limited", "suspicious_path", "unusual_method"]);

function safeDate(value, code = "STORAGE_INPUT_INVALID") {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new StorageError(code, "A valid timestamp is required.");
  return date;
}
function jsonValue(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.hasOwn(value, "ip")) {
    throw new StorageError("STORAGE_INPUT_INVALID", "Visitor record is invalid or contains prohibited plaintext IP data.");
  }
  try { return JSON.parse(JSON.stringify(value)); }
  catch { throw new StorageError("STORAGE_INPUT_INVALID", "Visitor record is not valid JSON data."); }
}
function materialize(row) {
  const record = { ...row.payload, _id: row._id };
  record.createdAt = safeDate(row.createdAt).toISOString();
  return record;
}
function escapeRegex(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function iso(value) { return safeDate(value).toISOString(); }

async function createMongoRepository({ uri, databaseName, clientFactory, now = () => new Date() }) {
  if (typeof uri !== "string" || !/^mongodb(?:\+srv)?:\/\//i.test(uri)) {
    throw new StorageError("MONGODB_URI_INVALID", "A valid MongoDB connection URL is required.");
  }
  const client = clientFactory ? clientFactory(uri) : new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
    maxPoolSize: 10,
    retryWrites: true
  });
  try {
    await client.connect();
    const db = client.db(databaseName || undefined);
    const visitors = db.collection("visitors");
    const requests = db.collection("request_analytics");
    const pages = db.collection("page_analytics");
    const security = db.collection("security_analytics");
    const sessions = db.collection("visitor_sessions");
    const adminSessions = db.collection("admin_sessions");
    const rateLimits = db.collection("rate_limit_buckets");
    const metadata = db.collection("analytics_metadata");

    // Collections are created automatically by MongoDB on first write.
    // Index creation is idempotent and safe to repeat at every startup.
    await Promise.all([
      visitors.createIndex({ createdAt: -1, _id: -1 }),
      visitors.createIndex({ ipHash: 1 }),
      visitors.createIndex({ "payload.geo.country": 1 }),
      visitors.createIndex({ "payload.device.category": 1 }),
      visitors.createIndex({ sessionIdentifier: 1, createdAt: 1 }),
      requests.createIndex({ createdAt: -1 }),
      requests.createIndex({ sessionId: 1, createdAt: -1 }),
      pages.createIndex({ createdAt: -1 }),
      pages.createIndex({ sessionId: 1, createdAt: -1 }),
      security.createIndex({ createdAt: -1 }),
      sessions.createIndex({ lastSeen: -1 }),
      adminSessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      rateLimits.createIndex({ updatedAt: 1 }, { expireAfterSeconds: 86400 })
    ]);
    await metadata.updateOne({ _id: "singleton" }, { $setOnInsert: { collectedFrom: now() } }, { upsert: true });

    let closed = false;
    const assertOpen = () => { if (closed) throw new StorageError("DATABASE_CLOSED", "Database repository is closed."); };
    const wrap = async operation => {
      assertOpen();
      try { return await operation(); }
      catch (error) {
        if (error instanceof StorageError) throw error;
        const wrapped = new StorageError("DATABASE_OPERATION_FAILED", "The MongoDB operation could not be completed.");
        wrapped.cause = error;
        throw wrapped;
      }
    };
    async function trimCollection(collection, limit, sortField = "createdAt") {
      const excess = await collection.find({}, { projection: { _id: 1 } }).sort({ [sortField]: -1, _id: -1 }).skip(limit).toArray();
      if (excess.length) await collection.deleteMany({ _id: { $in: excess.map(row => row._id) } });
    }
    async function getAnalytics() {
      const cutoff = new Date(now().getTime() - 30 * 86400000);
      const [meta, requestRows, pageRows, securityRows, sessionRows] = await Promise.all([
        metadata.findOne({ _id: "singleton" }),
        requests.find({ createdAt: { $gte: cutoff } }).sort({ createdAt: -1, _id: -1 }).limit(LIMITS.requests).toArray(),
        pages.find({ createdAt: { $gte: cutoff } }).sort({ createdAt: -1, _id: -1 }).limit(LIMITS.pages).toArray(),
        security.find({ createdAt: { $gte: cutoff } }).sort({ createdAt: -1, _id: -1 }).limit(LIMITS.security).toArray(),
        sessions.find({ lastSeen: { $gte: cutoff } }).sort({ lastSeen: -1 }).limit(LIMITS.sessions).toArray()
      ]);
      const toEvent = row => ({ ...row, createdAt: iso(row.createdAt), _id: undefined });
      return {
        version: 1,
        collectedFrom: iso(meta?.collectedFrom || now()),
        requests: requestRows.map(row => ({ method: row.method, path: row.path, status: row.status, duration: row.duration, createdAt: iso(row.createdAt), sessionId: row.sessionId || null, referrer: null })),
        pages: pageRows.map(row => ({ method: row.method, path: row.path, duration: row.duration == null ? null : row.duration, createdAt: iso(row.createdAt), sessionId: row.sessionId || null, title: null, referrer: null })),
        security: securityRows.map(row => ({ type: row.type, method: row.method, path: row.path, createdAt: iso(row.createdAt), sessionId: null })),
        sessions: sessionRows.map(row => ({ sessionId: row.sessionId, createdAt: iso(row.createdAt), lastSeen: iso(row.lastSeen), updatedAt: iso(row.updatedAt), requestCount: row.requestCount, firstPath: row.firstPath }))
      };
    }

    return {
      persistent: true,
      async ping() { return wrap(async () => { await db.command({ ping: 1 }); return true; }); },
      async close() { if (closed) return; closed = true; await client.close(); },
      async insert(input) {
        return wrap(async () => {
          const record = jsonValue(input);
          const createdAt = safeDate(record.createdAt);
          const id = typeof record._id === "string" && record._id.length <= 128 ? record._id : crypto.randomUUID();
          record._id = id;
          record.createdAt = createdAt.toISOString();
          const document = {
            _id: id, createdAt, ipHash: record.ipHash || null,
            country: record.geo?.country ?? record.country ?? null,
            deviceCategory: record.device?.category ?? record.device?.type ?? null,
            sessionIdentifier: record.analytics?.sessionId || null,
            payload: record
          };
          try { await visitors.insertOne(document); }
          catch (error) {
            if (error?.code === 11000) throw new StorageError("STORAGE_DUPLICATE_ID", "Visitor record identifier already exists.");
            throw error;
          }
          return materialize(document);
        });
      },
      async countByIpHash(hashes) {
        return wrap(async () => {
          const values = [...new Set((Array.isArray(hashes) ? hashes : [hashes]).filter(value => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value)))];
          return values.length ? visitors.countDocuments({ ipHash: { $in: values } }) : 0;
        });
      },
      async distinctIpCount() { return wrap(async () => (await visitors.distinct("ipHash", { ipHash: { $nin: [null, ""] } })).length); },
      async distinctIpCountSince(since) {
        return wrap(async () => (await visitors.distinct("ipHash", { createdAt: { $gte: safeDate(since) }, ipHash: { $nin: [null, ""] } })).length);
      },
      async returningVisitorCountSince(since) {
        return wrap(() => visitors.countDocuments({ createdAt: { $gte: safeDate(since) }, "payload.analytics.returningVisitor": true }));
      },
      async history({ page = 1, limit = 50, maxLimit = 100, search = "", country = "", device = "", ipSearchHashes = [] } = {}) {
        return wrap(async () => {
          const safePage = Math.max(1, Math.min(10000, Number.parseInt(page, 10) || 1));
          const safeLimit = Math.max(1, Math.min(Math.max(1, Math.min(1000, Number.parseInt(maxLimit, 10) || 100)), Number.parseInt(limit, 10) || 50));
          const filter = {};
          if (typeof country === "string" && country.trim()) filter.country = country.trim().slice(0, 80);
          if (typeof device === "string" && device.trim()) filter.deviceCategory = device.trim().slice(0, 30);
          const term = typeof search === "string" ? search.trim().slice(0, 80) : "";
          const hashes = [...new Set((Array.isArray(ipSearchHashes) ? ipSearchHashes : []).filter(hash => typeof hash === "string" && /^[a-f0-9]{64}$/i.test(hash)))];
          if (term) {
            const regex = new RegExp(escapeRegex(term), "i");
            const clauses = [
              { "payload.ipMasked": regex }, { "payload.geo.city": regex }, { "payload.geo.region": regex },
              { "payload.geo.country": regex }, { "payload.device.model": regex }, { "payload.device.vendor": regex },
              { "payload.browser.name": regex }, { "payload.os.name": regex }
            ];
            if (hashes.length) clauses.push({ ipHash: { $in: hashes } });
            filter.$or = clauses;
          }
          const [total, rows] = await Promise.all([
            visitors.countDocuments(filter),
            visitors.find(filter).sort({ createdAt: -1, _id: -1 }).skip((safePage - 1) * safeLimit).limit(safeLimit).toArray()
          ]);
          return { page: safePage, limit: safeLimit, total, pages: Math.ceil(total / safeLimit), data: rows.map(materialize) };
        });
      },
      async findById(id) {
        if (typeof id !== "string" || id.length > 128) return null;
        return wrap(async () => { const row = await visitors.findOne({ _id: id }); return row ? materialize(row) : null; });
      },
      async clearCreatedSince(cutoff) {
        return wrap(async () => {
          const date = safeDate(cutoff);
          const [deleted] = await Promise.all([
            visitors.deleteMany({ createdAt: { $gte: date } }),
            requests.deleteMany({ createdAt: { $gte: date } }),
            pages.deleteMany({ createdAt: { $gte: date } }),
            security.deleteMany({ createdAt: { $gte: date } }),
            sessions.deleteMany({ lastSeen: { $gte: date } })
          ]);
          return deleted.deletedCount;
        });
      },
      async clearAll() {
        return wrap(async () => {
          const result = await visitors.deleteMany({});
          await Promise.all([requests.deleteMany({}), pages.deleteMany({}), security.deleteMany({}), sessions.deleteMany({})]);
          await metadata.updateOne({ _id: "singleton" }, { $set: { collectedFrom: now() } }, { upsert: true });
          return result.deletedCount;
        });
      },
      async overview(at = new Date()) {
        return wrap(async () => {
          const current = safeDate(at);
          const since24 = new Date(current.getTime() - 86400000);
          const since7 = new Date(current.getTime() - 7 * 86400000);
          const [totalVisitors, last24h, countries, devices, browsers, operatingSystems, dailyRows] = await Promise.all([
            visitors.countDocuments({}),
            visitors.countDocuments({ createdAt: { $gte: since24 } }),
            visitors.aggregate([{ $match: { createdAt: { $gte: since24 }, country: { $nin: [null, ""] } } }, { $group: { _id: "$country", count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 8 }, { $project: { _id: 0, name: "$_id", count: 1 } }]).toArray(),
            visitors.aggregate([{ $match: { createdAt: { $gte: since24 }, deviceCategory: { $nin: [null, ""] } } }, { $group: { _id: "$deviceCategory", count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 8 }, { $project: { _id: 0, name: "$_id", count: 1 } }]).toArray(),
            visitors.aggregate([{ $match: { createdAt: { $gte: since24 } } }, { $group: { _id: "$payload.browser.name", count: { $sum: 1 } } }, { $match: { _id: { $nin: [null, ""] } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 8 }, { $project: { _id: 0, name: "$_id", count: 1 } }]).toArray(),
            visitors.aggregate([{ $match: { createdAt: { $gte: since24 } } }, { $group: { _id: "$payload.os.name", count: { $sum: 1 } } }, { $match: { _id: { $nin: [null, ""] } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 8 }, { $project: { _id: 0, name: "$_id", count: 1 } }]).toArray(),
            visitors.aggregate([{ $match: { createdAt: { $gte: since7 } } }, { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "UTC" } }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }, { $project: { _id: 0, date: "$_id", count: 1 } }]).toArray()
          ]);
          return { totalVisitors, last24h, countries, devices, browsers, operatingSystems, daily: dailyRows.slice(-7) };
        });
      },
      async getAnalytics() { return wrap(getAnalytics); },
      async saveAnalyticsBatch(events) {
        return wrap(async () => {
          if (!Array.isArray(events) || !events.length || events.length > 250) throw new StorageError("STORAGE_ANALYTICS_INPUT_INVALID", "Analytics batch is invalid.");
          const cutoff = new Date(now().getTime() - 30 * 86400000);
          for (const event of events) {
            if (!event || !["request", "page"].includes(event.type)) throw new StorageError("STORAGE_ANALYTICS_INPUT_INVALID", "Analytics event is invalid.");
            const createdAt = safeDate(event.createdAt, "STORAGE_ANALYTICS_INPUT_INVALID");
            const method = String(event.method || "").toUpperCase();
            const eventPath = String(event.path || "");
            const duration = event.duration == null && event.type === "page" ? null : Number(event.duration);
            const sessionId = event.sessionId == null ? null : String(event.sessionId);
            if (!/^[A-Z]{1,16}$/.test(method) || !eventPath.startsWith("/") || eventPath.startsWith("//") || /[?#\r\n\\]/.test(eventPath) || eventPath.length > 180 ||
                (sessionId && !/^[a-f0-9]{64}$/.test(sessionId)) || (!Number.isFinite(duration) && duration !== null) ||
                (duration !== null && (duration < 0 || duration > (event.type === "page" ? 3600000 : 600000))) ||
                (event.type === "request" && (!Number.isInteger(event.status) || event.status < 100 || event.status > 599))) {
              throw new StorageError("STORAGE_ANALYTICS_INPUT_INVALID", "Analytics event fields are invalid.");
            }
            const inferred = event.securityType || (event.type === "request" ? ({ 401: "unauthorized", 403: "forbidden", 404: "not_found", 429: "rate_limited" })[event.status] : null);
            if (inferred && !SECURITY_TYPES.has(inferred)) throw new StorageError("STORAGE_ANALYTICS_INPUT_INVALID", "Security event type is invalid.");
            const safePath = inferred === "not_found" || inferred === "suspicious_path" ? "/[redacted]" : eventPath;
            const base = { createdAt, method, path: safePath, sessionId, duration: duration === null ? null : Math.round(duration) };
            if (event.type === "request") await requests.insertOne({ ...base, status: event.status });
            else await pages.insertOne(base);
            if (sessionId) {
              await sessions.updateOne({ sessionId }, {
                $setOnInsert: { sessionId, createdAt, requestCount: 0, firstPath: eventPath },
                $max: { lastSeen: createdAt, updatedAt: createdAt },
                ...(event.type === "request" ? { $inc: { requestCount: 1 } } : {})
              }, { upsert: true });
            }
            if (inferred) await security.insertOne({ createdAt, type: inferred, method, path: safePath });
          }
          await Promise.all([
            requests.deleteMany({ createdAt: { $lt: cutoff } }), pages.deleteMany({ createdAt: { $lt: cutoff } }),
            security.deleteMany({ createdAt: { $lt: cutoff } }), sessions.deleteMany({ lastSeen: { $lt: cutoff } })
          ]);
          await Promise.all([
            trimCollection(requests, LIMITS.requests), trimCollection(pages, LIMITS.pages),
            trimCollection(security, LIMITS.security), trimCollection(sessions, LIMITS.sessions, "lastSeen")
          ]);
        });
      },
      async analyticsSnapshot() {
        return wrap(async () => {
          const analytics = await getAnalytics();
          const nowMs = now().getTime();
          const recent = (list, period) => list.filter(item => nowMs - Date.parse(item.createdAt) <= period);
          const lastHour = recent(analytics.requests, 3600000);
          const lastDayRequests = recent(analytics.requests, 86400000);
          const lastDayPages = recent(analytics.pages, 86400000);
          const lastDaySecurity = recent(analytics.security, 86400000);
          const statusCodes = new Map(), endpoints = new Map(), pageGroups = new Map();
          for (const event of analytics.requests) {
            statusCodes.set(event.status, (statusCodes.get(event.status) || 0) + 1);
            endpoints.set(event.path, (endpoints.get(event.path) || 0) + 1);
          }
          for (const event of analytics.pages) {
            const group = pageGroups.get(event.path) || [];
            group.push(event); pageGroups.set(event.path, group);
          }
          return {
            collectedFrom: analytics.collectedFrom,
            totalPageViews: analytics.pages.length,
            activeSessions: analytics.sessions.filter(item => nowMs - Date.parse(item.lastSeen) <= 1800000).length,
            lastHour: { requests: lastHour.length },
            last24h: { requests: lastDayRequests.length, pageViews: lastDayPages.length, sessions: analytics.sessions.filter(item => nowMs - Date.parse(item.createdAt) <= 86400000).length, securityEvents: lastDaySecurity.length },
            runtime: { totalRequests: analytics.requests.length, errors: analytics.requests.filter(item => item.status >= 500).length, averageResponseMs: analytics.requests.length ? Math.round(analytics.requests.reduce((sum, item) => sum + item.duration, 0) / analytics.requests.length) : 0 },
            statusCodes: [...statusCodes].map(([status, count]) => ({ status, count })).sort((a,b) => b.count - a.count),
            endpoints: [...endpoints].map(([path, count]) => ({ path, count })).sort((a,b) => b.count - a.count).slice(0,20),
            requestEvents: analytics.requests.slice(0,500),
            pageRows: [...pageGroups].map(([path, rows]) => { const measured = rows.filter(row => Number.isFinite(row.duration)); return { path, views: rows.length, averageDuration: measured.length ? Math.round(measured.reduce((sum,row) => sum + row.duration, 0) / measured.length) : null }; }).sort((a,b) => b.views - a.views).slice(0,50),
            sessions: analytics.sessions,
            securityEvents: analytics.security.slice(0,200),
            availability: { historical: false, collectedFrom: analytics.collectedFrom, retentionDays: 30, requestEventsCapped: analytics.requests.length >= LIMITS.requests, pageEventsCapped: analytics.pages.length >= LIMITS.pages, securityEventsCapped: analytics.security.length >= LIMITS.security }
          };
        });
      },
      async sessionAnalyticsDetail(sessionId) {
        if (typeof sessionId !== "string" || !/^[a-f0-9]{64}$/.test(sessionId)) return null;
        return wrap(async () => {
          const [session, pageRows, requestRows] = await Promise.all([
            sessions.findOne({ sessionId }),
            pages.find({ sessionId }).sort({ createdAt: -1 }).limit(MAX_SESSION_EVENTS).toArray(),
            requests.find({ sessionId }).sort({ createdAt: -1 }).limit(MAX_SESSION_EVENTS).toArray()
          ]);
          if (!session) return null;
          return {
            session: { sessionId, createdAt: iso(session.createdAt), lastSeen: iso(session.lastSeen), updatedAt: iso(session.updatedAt), requestCount: session.requestCount, firstPath: session.firstPath, ipHash: null, userAgent: null, referrer: null },
            pages: pageRows.map(row => ({ createdAt: iso(row.createdAt), method: row.method, path: row.path, duration: row.duration, sessionId, ipHash: null })),
            requests: requestRows.map(row => ({ createdAt: iso(row.createdAt), method: row.method, path: row.path, status: row.status, duration: row.duration, sessionId, referrer: null })),
            visitors: []
          };
        });
      },
      async findVisitorsForSession(sessionId) {
        if (typeof sessionId !== "string" || !/^[a-f0-9]{64}$/.test(sessionId)) return [];
        return wrap(async () => (await visitors.find({ sessionIdentifier: sessionId }).sort({ createdAt: 1 }).limit(100).toArray()).map(materialize));
      },
      async createAdminSession(tokenHash, expiresAt) {
        if (!/^[a-f0-9]{64}$/.test(tokenHash)) throw new StorageError("SESSION_INPUT_INVALID", "Administrator session is invalid.");
        return wrap(async () => {
          await adminSessions.deleteMany({ expiresAt: { $lte: now() } });
          await adminSessions.insertOne({ _id: tokenHash, createdAt: now(), expiresAt: safeDate(expiresAt) });
        });
      },
      async hasAdminSession(tokenHash) {
        if (!/^[a-f0-9]{64}$/.test(tokenHash)) return false;
        return wrap(async () => Boolean(await adminSessions.findOne({ _id: tokenHash, expiresAt: { $gt: now() } }, { projection: { _id: 1 } })));
      },
      async revokeAdminSession(tokenHash) {
        if (!/^[a-f0-9]{64}$/.test(tokenHash)) return;
        return wrap(async () => { await adminSessions.deleteOne({ _id: tokenHash }); });
      },
      async consumeRateLimit(bucketHash, windowMs, max) {
        if (!/^[a-f0-9]{64}$/.test(bucketHash) || !Number.isInteger(windowMs) || windowMs < 1 || !Number.isInteger(max) || max < 1) throw new StorageError("RATE_LIMIT_CONFIG_INVALID", "Rate limit configuration is invalid.");
        return wrap(async () => {
          const current = now();
          const row = await rateLimits.findOneAndUpdate(
            { _id: bucketHash },
            [{ $set: { windowStartedAt: { $cond: [{ $or: [{ $eq: ["$windowStartedAt", null] }, { $lte: ["$windowStartedAt", new Date(current.getTime() - windowMs)] }] }, current, "$windowStartedAt"] }, requestCount: { $cond: [{ $or: [{ $eq: ["$windowStartedAt", null] }, { $lte: ["$windowStartedAt", new Date(current.getTime() - windowMs)] }] }, 1, { $add: [{ $ifNull: ["$requestCount", 0] }, 1] }] }, updatedAt: current } }],
            { upsert: true, returnDocument: "after" }
          );
          const document = row?.value || row;
          return { allowed: document.requestCount <= max, remaining: Math.max(0, max - document.requestCount), resetAt: new Date(document.windowStartedAt.getTime() + windowMs) };
        });
      }
    };
  } catch (error) {
    await client.close().catch(() => {});
    if (error instanceof StorageError) throw error;
    const wrapped = new StorageError("DATABASE_CONNECTION_FAILED", "MongoDB could not be connected or initialized.");
    wrapped.cause = error;
    throw wrapped;
  }
}

module.exports = { createMongoRepository, LIMITS };
