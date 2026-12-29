// Data backends. Both expose:
//   list(collection, opts?) -> records[]
//   getOne(collection, id) -> record
//   create(collection, body) -> record
//   update(collection, id, body) -> record
//   remove(collection, id)

export const READ_TIMEOUT_MS = 10_000;
export const WRITE_TIMEOUT_MS = 15_000;

/** Percent-encode a collection name or record id before placing it in a URL path. */
export function encodePathSegment(value) {
  return encodeURIComponent(String(value ?? ""));
}

export class ApiError extends Error {
  constructor(message, { status = 0, isTimeout = false, isNetworkError = false, isAuthError = false } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.isTimeout = isTimeout;
    this.isNetworkError = isNetworkError;
    this.isAuthError = isAuthError;
  }
}

/** Talks to PocketBase's REST API with AbortController timeouts and Cache-Control: no-cache. */
export function createPocketBaseApi(baseUrl = "", { readTimeoutMs = READ_TIMEOUT_MS, writeTimeoutMs = WRITE_TIMEOUT_MS, getAuthToken = null } = {}) {
  async function request(url, options = {}, timeoutMs = readTimeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = {
      "Cache-Control": "no-cache",
      ...(options.headers || {})
    };
    const token = typeof getAuthToken === "function" ? getAuthToken() : null;
    if (token) headers["Authorization"] = `Bearer ${token}`;

    try {
      const res = await fetch(url, { ...options, headers, cache: "no-store", signal: controller.signal });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new ApiError(`${res.status} ${text}`.trim(), {
          status: res.status,
          isAuthError: res.status === 401
        });
      }
      return res;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err && err.name === "AbortError") {
        throw new ApiError(`Request timed out after ${timeoutMs}ms`, { isTimeout: true, isNetworkError: true });
      }
      throw new ApiError(err?.message || "Network error", { isNetworkError: true });
    } finally {
      clearTimeout(timer);
    }
  }

  const json = body => ({
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  return {
    async list(collection, options = {}) {
      const params = new URLSearchParams({ perPage: String(options.perPage || 500) });
      if (options.filter) params.set("filter", options.filter);
      if (options.sort) params.set("sort", options.sort);
      const base = `${baseUrl}/api/collections/${encodePathSegment(collection)}/records?${params.toString()}`;
      const first = await (await request(base, { method: "GET" }, readTimeoutMs)).json();
      let items = first.items || [];
      for (let p = 2; p <= (first.totalPages || 1); p++) {
        const page = await (await request(`${base}&page=${p}`, { method: "GET" }, readTimeoutMs)).json();
        items = items.concat(page.items || []);
      }
      return items;
    },
    async getOne(collection, id) {
      const res = await request(`${baseUrl}/api/collections/${encodePathSegment(collection)}/records/${encodePathSegment(id)}`, { method: "GET" }, readTimeoutMs);
      return res.json();
    },
    async create(collection, body) {
      const res = await request(`${baseUrl}/api/collections/${encodePathSegment(collection)}/records`, { method: "POST", ...json(body) }, writeTimeoutMs);
      return res.json();
    },
    async update(collection, id, body) {
      const res = await request(`${baseUrl}/api/collections/${encodePathSegment(collection)}/records/${encodePathSegment(id)}`, { method: "PATCH", ...json(body) }, writeTimeoutMs);
      return res.json();
    },
    async remove(collection, id) {
      await request(`${baseUrl}/api/collections/${encodePathSegment(collection)}/records/${encodePathSegment(id)}`, { method: "DELETE" }, writeTimeoutMs);
    }
  };
}

/**
 * Keeps everything in memory — used by demo mode and unit tests.
 * Maintains `updated` timestamps so OCC checks work identically to PocketBase.
 */
export function createMemoryApi(seed = {}) {
  let nextId = 1;
  let tick = 1;
  const newId = () => `mem${String(nextId++).padStart(12, "0")}`;
  const stamp = () => `2026-12-28 12:00:${String((tick++) % 60).padStart(2, "0")}.${String(tick).padStart(3, "0")}Z`;
  const store = {};
  for (const [collection, records] of Object.entries(seed)) {
    store[collection] = records.map(r => ({
      id: r.id || newId(),
      updated: r.updated || stamp(),
      ...r
    }));
  }
  const table = c => (store[c] ||= []);
  const copy = r => JSON.parse(JSON.stringify(r));
  const find = (c, id) => {
    const rec = table(c).find(r => r.id === id);
    if (!rec) throw new ApiError(`404 ${c}/${id} not found`, { status: 404 });
    return rec;
  };

  function applySimpleFilter(records, filter) {
    if (!filter) return records;
    const m = String(filter).match(/^(\w+)\s*>=\s*["']([^"']+)["']$/);
    if (!m) return records;
    const [, field, minVal] = m;
    return records.filter(r => !r[field] || String(r[field]) >= minVal);
  }

  return {
    isDemo: true,
    async list(collection, options = {}) {
      return applySimpleFilter(table(collection), options.filter).map(copy);
    },
    async getOne(collection, id) {
      return copy(find(collection, id));
    },
    async create(collection, body) {
      const rec = { ...copy(body), id: newId(), updated: stamp() };
      table(collection).push(rec);
      return copy(rec);
    },
    async update(collection, id, body) {
      const rec = find(collection, id);
      Object.assign(rec, copy(body), { updated: stamp() });
      return copy(rec);
    },
    async remove(collection, id) {
      find(collection, id);
      store[collection] = table(collection).filter(r => r.id !== id);
    }
  };
}
