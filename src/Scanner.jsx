// SKU Scanner 3.5.1 · React, Vite, Tesseract.js · Uses the v3.5.1 CSS and photos_batch backend.
// Photo misses share a 40 ms window, with up to 15 Drive thumbnails per POST.
// Warm reads bypass the window. Real device latency depends on storage, decoding and paint.
// The catalog and public Drive thumbnails are disposable IndexedDB copies, separate from writes.
// Catalog reads can be stale. Sheets validates every stock mutation. Refresh after external edits.
// The cache is local to this browser profile. Forgetting the key locks the UI but does not erase site data.
// Tested in Chromium with synthetic camera frames and simulated Sheets. Verify real labels on device.
// Restock reads the visible frame. Only confirmed batches sync automatically, including after reload.
// Saved drafts require review. Single-card changes use the existing online confirmation and retry flow.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createWorker, PSM } from "tesseract.js";
import "./Scanner.css";

const ENDPOINT = import.meta.env.VITE_GOOGLE_SCRIPT_URL;

const SCOPE = "sku-scanner:v1:" + ENDPOINT;
const REVIEW_BELOW = 80; // Pilot setting, not a probability. Tune with real labels.
const DIGITS = /^[0-9]{5}$/;
const isEndpoint = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(ENDPOINT);

function parseSku(text) {
  const m = /^(?:([0-9]{5})|#[ \t]*([0-9]{5})[ \t]*#)$/.exec(text.trim());
  return m?.[1] ?? m?.[2] ?? null;
}

const MAX_DELTA = 500;
const MAX_LINES = 30;
const RECEIVING = SCOPE + ":receiving:v1";
const stockAmount = text => /^[1-9]\d{0,2}$/.test(text) && Number(text) <= MAX_DELTA
  ? Number(text) : null;

// Tesseract 6+ nests words under blocks. Columns can be in different blocks.
// Keep each word's punctuation and regroup by baseline before looking right.
function manifestRows(data) {
  const lines = data.lines?.length ? data.lines : (data.blocks || []).flatMap(b =>
    (b.paragraphs || []).flatMap(p => p.lines || []));
  const words = data.words?.length ? data.words : lines.flatMap(l => l.words || []);
  const height = w => w.bbox.y1 - w.bbox.y0;
  const middle = w => w.bbox.y0 + height(w) / 2;
  const aligned = (a, b) => {
    const tolerance = /^[.,]$/.test(b.text.trim()) ? 0.55 : 0.45;
    return Math.abs(middle(a) - middle(b)) <= tolerance * Math.max(height(a), height(b));
  };
  const groups = [];
  // Anchor each line on a full-size glyph so a decimal point can't start a new row.
  const boxes = words.filter(w => w.bbox && height(w) > 0 && w.bbox.x1 > w.bbox.x0 && w.text?.trim());
  for (const w of boxes.sort((a, b) => height(b) - height(a))) {
    let best, distance = Infinity;
    for (const group of groups) {
      const d = Math.abs(middle(group[0]) - middle(w));
      if (d < distance && aligned(group[0], w)) { best = group; distance = d; }
    }
    if (best) best.push(w);
    else groups.push([w]);
  }
  if (groups.length) {
    return groups.sort((a, b) => middle(a[0]) - middle(b[0])).map(group =>
      group.sort((a, b) => a.bbox.x0 - b.bbox.x0));
  }
  // Older workers may provide only text. Never join two OCR lines.
  const raw = lines.map(l => l.text || l.words?.map(w => w.text).join(" ")).filter(Boolean);
  return (raw.length ? raw : (data.text || "").split(/\r?\n/)).map(line =>
    line.trim().split(/\s+/).map(text => ({ text, confidence: data.confidence })));
}

function parseManifest(data) {
  const rows = [];
  for (const words of manifestRows(data)) {
    // A vertical rule may be fused into a word, as in "43082|16".
    const cells = words.flatMap(w => w.text.normalize("NFKC").trim()
      .split(/[\s|¦│:]+/).filter(Boolean).map(text => ({ text, word: w })));
    for (let i = 0; i < cells.length; i++) {
      const { text, word } = cells[i];
      const sku = parseSku(text);
      if (!sku) continue;
      const prev = cells[i - 1], next = cells[i + 1], tail = cells[i + 2];
      const left = prev?.text || "", right = next?.text || "";
      const box = word.bbox, last = prev?.word.bbox;
      const closeSlash = left === "/" && last && box && box.x0 - last.x1 < (box.y1 - box.y0) * 0.16;
      // OCR can split a longer number at an almost imperceptible gap.
      const splitLeft = /^\d+$/.test(left) && box && last && last !== box &&
        box.x0 - last.x1 < (box.y1 - box.y0) * 0.10 && !/[|¦│:]/.test(prev.word.text + word.text);
      // Permit "G2 motor / 43049", reject e.g. "01.PJD. 01039", "0 . 05896" and split dates.
      if (/[.,\\]$/.test(left) || /.+\/$/.test(left) || closeSlash || splitLeft ||
          (left === "/" && /^[\d./]+$/.test(cells[i - 2]?.text || "")) || /^[.,/\\]/.test(right)) continue;
      const q = next?.word.bbox;
      if (q && box && q !== box && /^\d+$/.test(right) && q.x0 - box.x1 < (box.y1 - box.y0) * 0.10 &&
          !/[|¦│:]/.test(word.text + next.word.text)) continue;
      const onRight = !box || !q || word === next.word || (
        q.x0 >= box.x1 && Math.abs((box.y1 + box.y0) - (q.y1 + q.y0)) <=
          0.9 * Math.max(box.y1 - box.y0, q.y1 - q.y0));
      const integer = onRight && /^\d{1,4}$/.test(right) && !/^[.,/\\]/.test(tail?.text || "") &&
        !/^(?:x|×)$/i.test(tail?.text || "");
      const amount = integer ? String(Number(right)) : "";
      const unsure = [word, ...(integer ? [next.word] : [])].some(w =>
        !Number.isFinite(w.confidence) || w.confidence < REVIEW_BELOW);
      rows.push({ sku, amount, unsure });
    }
  }
  if (!rows.length) throw problem("No isolated five-digit SKU. Reframe the label or enter it manually.", "READ");
  if (rows.length > MAX_LINES) throw problem("Over 30 lines. Scan this slip in smaller sections.", "READ");
  return rows;
}

function makeId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (b, i) =>
    ([4, 6, 8, 10].includes(i) ? "-" : "") + b.toString(16).padStart(2, "0")
  ).join("");
}

function problem(message, code, retryable = false) {
  return Object.assign(new Error(message), { code, retryable });
}

// URLSearchParams enables a simple form POST. Never use no-cors: we need the receipt.
async function request(fields, key, controller) {
  if (!isEndpoint) throw problem("Check the Apps Script /exec URL.", "CONFIG");
  if (!key) throw problem("Enter your scanner key.", "AUTH");
  const timeout = setTimeout(() => controller.abort(), fields.action === "sync_all" ? 90000 : 25000);
  try {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      body: new URLSearchParams({ ...fields, key }),
      signal: controller.signal,
      redirect: "follow",
      credentials: "omit",
      cache: "no-store",
    });
    if (!response.ok) {
      throw problem("Sheets returned HTTP " + response.status + ".", "HTTP",
        response.status === 429 || response.status >= 500 || response.status === 408);
    }
    const data = await response.json();
    if (data?.ok === false) {
      const error = problem(typeof data.error === "string" ? data.error : "Sheets rejected the request.", data.code || "SERVER",
        data.retryable === true);
      if (fields.action === "adjust" && data.code === "NEGATIVE") {
        if (data.eventId !== fields.eventId || data.sku !== fields.sku ||
            data.sheetName !== fields.sheetName || data.row !== fields.row) {
          throw problem("Unmatched stock rejection.", "PROTOCOL", true);
        }
        error.quantity = isNonnegativeInt(data.quantity) ? data.quantity : null;
      }
      throw Object.assign(error, { rejectedByServer: true, eventId: data.eventId, sku: data.sku });
    }
    const identity = fields.action === "search" ? "query" : "sku";
    const matches = fields.action === "sync_all" ? Array.isArray(data?.rows) :
      fields.action === "photos_batch" ? Array.isArray(data?.photos) :
      fields.action === "photo" ? data?.imageUrl === fields.imageUrl && data?.sku === fields.sku &&
        data?.sheetId === fields.sheetId && data?.row === fields.row :
      fields.action === "batch_lookup" ? JSON.stringify(data?.skus) === fields.skus :
      fields.action === "batch_restock" ? Array.isArray(data?.receipts) : data?.[identity] === fields[identity];
    if (data?.ok !== true || data.action !== fields.action || !matches) {
      throw problem("Update the Apps Script deployment.", "PROTOCOL");
    }
    return data;
  } catch (error) {
    if (error.retryable !== undefined) throw error;
    if (error instanceof SyntaxError) throw problem("Check Apps Script deployment access.", "PROTOCOL");
    throw problem(controller.signal.aborted ? "Sheets timed out." : "Cannot reach Sheets.", "NETWORK", true);
  } finally {
    clearTimeout(timeout);
  }
}

const destinationKey = m => m.sheetId + ":" + m.row;
const targetFields = ["sheetName", "sheetId", "row", "binSnapshot"];

function validDestination(m) {
  return typeof m.sheetName === "string" && !!m.sheetName.trim() &&
    isNonnegativeInt(m.sheetId) && Number.isSafeInteger(m.row) && m.row > 1 &&
    typeof m.binSnapshot === "string";
}

function validBatch(items) {
  return Array.isArray(items) && items.length > 0 && items.length <= MAX_LINES &&
    items.every(x => x && typeof x.sku === "string" && DIGITS.test(x.sku) &&
      typeof x.eventId === "string" && UUID4.test(x.eventId) &&
      typeof x.capturedAt === "string" && Number.isFinite(Date.parse(x.capturedAt)) &&
      new Date(x.capturedAt).toISOString() === x.capturedAt && validDelta(x.delta, "Restock") &&
      (x.logOnly === true ? targetFields.every(k => !(k in x)) :
        x.logOnly === undefined && validDestination(x))) &&
    new Set(items.map(x => x.eventId)).size === items.length;
}

async function batchLookup(skus, key, job) {
  const data = await request({ action: "batch_lookup", skus: JSON.stringify(skus) }, key, job);
  const choices = new Map(skus.map(sku => [sku, []]));
  const bad = () => problem("Incomplete inventory response. Retry lookup.", "PROTOCOL", true);
  if (!Array.isArray(data.matches) || !Array.isArray(data.notFound)) throw bad();
  const seen = new Set();
  for (const m of data.matches) {
    if (!m || !choices.has(m.sku) || !validDestination(m) || seen.has(destinationKey(m)) ||
        ![m.title, m.bin, m.stockIssue, m.photoUrl].every(v => typeof v === "string") ||
        !(isNonnegativeInt(m.quantity) || (m.quantity === null && m.stockIssue))) throw bad();
    seen.add(destinationKey(m));
    choices.get(m.sku).push(m);
  }
  const missing = skus.filter(sku => !choices.get(sku).length);
  if (missing.length !== data.notFound.length || !missing.every(s => data.notFound.includes(s))) throw bad();
  return choices;
}

// The two durable write queues keep their original databases and schemas.
// This database contains disposable read data only. Never store SCANNER_KEY here.
const CACHE_DB = SCOPE + ":catalog:v1";
const CATALOG_TTL = 15 * 60 * 1000;
const PHOTO_LIMIT = 3; // Concurrent HTTP batches, including across tabs with Web Locks.
const PHOTO_BATCH_SIZE = 15;
const PHOTO_BATCH_DELAY = 40;
const PHOTO_SMALL_GRID = 8; // Treat up to four two-column rows as one visible group.
const PHOTO_RESERVE = 8 * 1024 * 1024;
const DRIVE_IMAGE = /^https:\/\/drive\.google\.com\/thumbnail\?id=[A-Za-z0-9_-]{1,256}&sz=w600(?:&resourcekey=[A-Za-z0-9_-]{1,256})?$/;
const CatalogContext = createContext(null);
const idb = req => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

function cacheDatabase() {
  let opening, connection, generation = 0;
  function close() {
    generation++;
    connection?.close();
    opening = connection = null;
  }
  function open() {
    if (opening) return opening;
    const version = generation;
    opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(CACHE_DB, 1);
      let blocked = false;
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore("meta");
        db.createObjectStore("catalog", { keyPath: ["sheetId", "row"] })
          .createIndex("position", "position", { unique: true });
        db.createObjectStore("photos", { keyPath: "key" }).createIndex("byteSize", "byteSize");
      };
      req.onblocked = () => { blocked = true; reject(new Error("Cache upgrade blocked.")); };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        if (blocked || version !== generation) {
          req.result.close();
          reject(new Error("Cache connection closed."));
          return;
        }
        connection = req.result;
        connection.onversionchange = close;
        connection.onclose = close;
        resolve(connection);
      };
    }).catch(error => { if (version === generation) opening = null; throw error; });
    return opening;
  }
  // Only await IndexedDB requests inside work. The commit event is the durability boundary.
  async function run(names, mode, work) {
    const db = await open();
    const tx = db.transaction(names, mode);
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error("Cache transaction aborted."));
    });
    try {
      const stores = Object.fromEntries(names.map(name => [name, tx.objectStore(name)]));
      const [value] = await Promise.all([work(stores), done]);
      return value;
    } catch (error) {
      try { tx.abort(); } catch { /* Already finished. */ }
      await done.catch(() => {});
      throw error;
    }
  }
  return { run, close };
}

const photoUrl = item => item.imageUrl || item.photoUrl || "";
function photoKey(item) {
  const url = photoUrl(item);
  return DRIVE_IMAGE.test(url) ? (item.sku || destinationKey(item)) + "::" + url : "";
}

// Send only the fields accepted by photos_batch. Preserve leading zeroes in SKUs.
function photoItem(source) {
  if (!source || !photoKey(source)) return null;
  const sheetId = Number(source.sheetId), row = Number(source.row);
  const sku = source.sku ?? "";
  if (!isNonnegativeInt(sheetId) || !Number.isSafeInteger(row) || row < 2 ||
      typeof sku !== "string" || (sku && !DIGITS.test(sku))) return null;
  return { sheetId, row, sku, imageUrl: photoUrl(source) };
}

function parseBins(row) {
  const bins = JSON.parse(row.binSnapshot);
  if (!Array.isArray(bins) || !bins.every(v => typeof v === "string")) throw new Error("Invalid bin list.");
  return bins.map(v => v.trim()).filter(Boolean).join(" / ");
}

function checkSnapshot(data) {
  const { rows, index, syncedAt } = data;
  const bad = () => problem("Incomplete catalog. The previous copy was kept.", "CATALOG");
  if (!Array.isArray(rows) || typeof syncedAt !== "string" || !Number.isFinite(Date.parse(syncedAt)) ||
      !index || !Number.isSafeInteger(index.maxMatches) || index.maxMatches < 1 ||
      !Array.isArray(index.titleHeaders) || !index.titleHeaders.every(v => typeof v === "string") ||
      !index.photoText || typeof index.photoText !== "object" || Array.isArray(index.photoText)) throw bad();
  for (const [i, values] of Object.entries(index.photoText)) {
    if (!/^(0|[1-9]\d*)$/.test(i) || Number(i) >= rows.length ||
        !Array.isArray(values) || !values.every(v => typeof v === "string")) throw bad();
  }
  const seen = new Set();
  for (const r of rows) {
    if (!r || !validDestination(r) || seen.has(destinationKey(r)) ||
        typeof r.sku !== "string" || (r.sku && !DIGITS.test(r.sku)) ||
        typeof r.hasPhoto !== "boolean" || typeof r.imageUrl !== "string" ||
        typeof r.url !== "string" || typeof r.stockIssue !== "string" ||
        !Array.isArray(r.headers) || !Array.isArray(r.values) || r.headers.length !== r.values.length ||
        !r.headers.every(h => typeof h === "string") || !r.values.every(v => typeof v === "string") ||
        !Number.isSafeInteger(r.qtyIndex) || r.qtyIndex < -1 || r.qtyIndex >= r.values.length ||
        !(isNonnegativeInt(r.quantity) || (r.quantity === null && r.stockIssue))) throw bad();
    try { parseBins(r); } catch { throw bad(); }
    seen.add(destinationKey(r));
  }
}

function sameTarget(row, event) {
  return !!row && row.sku === event.sku &&
    targetFields.every(field => row[field] === event[field]);
}

function withQuantity(row, quantity) {
  const values = row.values.slice();
  values[row.qtyIndex] = String(quantity);
  return { ...row, values, quantity, stockIssue: "" };
}

// Position preserves the original tab order even when Sheet IDs are not sequential.
// Each search compares individual cells just like lookup_ in the deployed script.
function buildIndex(data) {
  checkSnapshot(data);
  const { rows, index } = data;
  const bySku = new Map(), positions = new Map(), keys = new Set();
  const terms = (row, i) => [row.sheetName, ...row.values, ...(index.photoText[i] || [])]
    .map(v => v.toLowerCase());
  const text = rows.map((row, i) => {
    positions.set(destinationKey(row), i);
    if (row.sku) {
      if (!bySku.has(row.sku)) bySku.set(row.sku, []);
      bySku.get(row.sku).push(i);
    }
    const id = photoKey(row);
    if (id) keys.add(id);
    return terms(row, i);
  });

  function lookup(fields) {
    const { action, sku, query } = fields;
    const matches = [], limit = index.maxMatches;
    let truncated = false;
    if (action === "find") {
      const ids = bySku.get(sku) || [];
      for (const i of ids.slice(0, limit)) matches.push(rows[i]);
      truncated = ids.length > limit;
    } else {
      const words = query.trim().toLowerCase().split(/\s+/);
      for (let i = 0; i < rows.length; i++) {
        if (!words.every(word => text[i].some(cell => cell.includes(word)))) continue;
        if (matches.length === limit) { truncated = true; break; }
        matches.push(rows[i]);
      }
    }
    return { ok: true, ...fields, found: matches.length > 0, matches, truncated };
  }

  // Receiving needs every destination, even when the visual search grid would truncate.
  function batch(skus) {
    return new Map(skus.map(sku => [sku, (bySku.get(sku) || []).map(i => {
      const r = rows[i];
      const names = r.headers.map(v => v.trim().replace(/\s+/g, " ").toLowerCase());
      let title = "";
      for (const label of index.titleHeaders) {
        const j = names.indexOf(label.trim().replace(/\s+/g, " ").toLowerCase());
        if (j >= 0 && r.values[j].trim()) { title = r.values[j].trim(); break; }
      }
      return { sku, sheetId: r.sheetId, row: r.row, sheetName: r.sheetName,
        quantity: r.quantity, stockIssue: r.stockIssue, binSnapshot: r.binSnapshot,
        title: title || sku, bin: parseBins(r), photoUrl: r.imageUrl, hasPhoto: r.hasPhoto };
    })]));
  }

  function patch(changes) {
    for (const change of changes) {
      const i = positions.get(destinationKey(change));
      if (!sameTarget(rows[i], change) || rows[i].qtyIndex < 0 || !isNonnegativeInt(change.quantity)) return false;
    }
    for (const change of changes) {
      const i = positions.get(destinationKey(change));
      rows[i] = withQuantity(rows[i], change.quantity);
      text[i] = terms(rows[i], i);
    }
    return true;
  }
  return { lookup, batch, patch, keys, count: rows.length };
}


const emptyUsage = () => ({ count: 0, bytes: 0, epoch: makeId() });

function decodePhoto(data, item) {
  const cleanB64 = String(data.base64 || "").replace(/\s+/g, "");
  if (
    Number(data.sheetId) !== Number(item.sheetId) ||
    Number(data.row) !== Number(item.row) ||
    String(data.sku ?? "") !== String(item.sku ?? "") ||
    data.imageUrl !== photoUrl(item) ||
    !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(data.mimeType) ||
    !Number.isSafeInteger(data.byteSize) ||
    data.byteSize < 12 ||
    data.byteSize > 512 * 1024 ||
    !cleanB64
  ) {
    throw problem("Invalid thumbnail response.", "PHOTO");
  }
  const raw = atob(cleanB64);
  if (raw.length !== data.byteSize) throw problem("Incomplete thumbnail.", "PHOTO");
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: data.mimeType });
}


// Only Drive thumbnails enter this service. A future bulk action can pass its
// complete list to ensure(). Identical SKU + URL pairs share one in-flight job.
function createPhotoCache({ db, accessKey, owner, enabled, validKeys, patch, publish, rejected }) {
  const tasks = new Map(), queue = [], occupied = new Map();
  let timer = null;
  let generation = 0, clearing = false, full = false;
  const warn = error => {
    if (error?.name === "QuotaExceededError") full = true;
    patch({ photoError: full ? "Photo storage is full. Clear cached photos to free space." :
      "Photo cache unavailable. Online images can still be displayed." });
  };
  function stats(usage, resetWarning = false) {
    patch({ photoCount: usage?.count || 0, photoBytes: usage?.bytes || 0,
      ...(resetWarning && !full ? { photoError: "" } : {}) });
  }
  function usageRecord() {
    return db.run(["meta"], "readwrite", async ({ meta }) => {
      const info = await idb(meta.get("usage"));
      if (info) return info;
      const initial = emptyUsage();
      meta.put(initial, "usage");
      return initial;
    });
  }
  async function inspect() {
    try { stats(await usageRecord()); }
    catch (error) { warn(error); }
  }

  // Walk index keys rather than loading every Blob. During a catalog swap this
  // runs in the same transaction as the new rows, including the usage totals.
  async function prune(keys, stores) {
    if (!stores) {
      const usage = await db.run(["photos", "meta"], "readwrite", s => prune(keys, s));
      stats(usage);
      publish("photos");
      return;
    }
    const { photos, meta } = stores;
    const previous = await idb(meta.get("usage"));
    const savedKeys = await idb(photos.getAllKeys());
    if (previous && previous.count === savedKeys.length && savedKeys.every(id => keys.has(id))) {
      return previous;
    }
    const usage = emptyUsage();
    await new Promise((resolve, reject) => {
      const req = photos.index("byteSize").openKeyCursor();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { resolve(); return; }
        if (keys.has(cursor.primaryKey)) {
          usage.count++;
          usage.bytes += cursor.key;
        } else photos.delete(cursor.primaryKey);
        cursor.continue();
      };
    });
    meta.put(usage, "usage");
    return usage;
  }

  function cancel() {
    generation++;
    clearTimeout(timer);
    timer = null;
    for (const controller of occupied.values()) controller.abort();
    for (const job of tasks.values()) job.resolve(null);
    queue.length = 0;
    tasks.clear();
  }
  async function clear() {
    if (clearing) return;
    clearing = true;
    cancel();
    patch({ clearing: true, photoError: "" });
    try {
      const usage = emptyUsage();
      await db.run(["photos", "meta"], "readwrite", ({ photos, meta }) => {
        photos.clear();
        meta.put(usage, "usage");
      });
      full = false;
      stats(usage);
      publish("clear");
    } catch (error) { warn(error); }
    finally { clearing = false; patch({ clearing: false }); }
  }

  async function forget(id) {
    try {
      const usage = await db.run(["photos", "meta"], "readwrite", async ({ photos, meta }) => {
        const record = await idb(photos.get(id));
        const u = await idb(meta.get("usage"));
        if (record && u && record.owner === owner()) {
          photos.delete(id);
          u.count = Math.max(0, u.count - 1);
          u.bytes = Math.max(0, u.bytes - record.byteSize);
          meta.put(u, "usage");
        }
        return u;
      });
      stats(usage);
      publish("photos");
    } catch (error) { warn(error); }
  }

  // Read thumbnails requested in the same JS turn in one readonly transaction.
  // Cache hits never wait for a timer, a network slot or an online connection.
  let reads = new Map();
  async function flushReads() {
    const pending = reads;
    reads = new Map();
    const ids = Array.from(pending.keys());
    const token = generation, user = owner();
    let entries;
    try {
      entries = await db.run(["photos"], "readonly", ({ photos }) =>
        Promise.all(ids.map(id => idb(photos.get(id)))));
    } catch (error) {
      if (token === generation && enabled()) warn(error);
    }
    const active = token === generation && enabled() && user === owner() && !clearing;
    ids.forEach((id, i) => {
      const record = entries?.[i];
      const hit = active && record?.owner === user && record.blob instanceof Blob &&
        record.blob.size === record.byteSize && record.byteSize > 0;
      pending.get(id).resolve(hit ? record.blob : null);
    });
  }

  function read(item) {
    const id = photoKey(item);
    if (!id || !enabled() || !owner() || clearing) return Promise.resolve(null);
    if (!reads.has(id)) {
      if (!reads.size) queueMicrotask(flushReads);
      const entry = {};
      entry.promise = new Promise(resolve => { entry.resolve = resolve; });
      reads.set(id, entry);
    }
    return reads.get(id).promise;
  }

  // The validated URL and SKU are the cache identity. A moved row or missing
  // compound catalog key must not discard a valid photo. Keep all writes and
  // their byte and count updates in one transaction, isolated from scan queues.
  async function save(entries, epoch, token) {
    if (!entries.length || full || !owner() || token !== generation || !enabled()) return;
    try {
      const bytes = entries.reduce((total, entry) => total + entry.blob.size, 0);
      let estimate;
      try { estimate = await navigator.storage?.estimate?.(); } catch { /* Optional storage hint. */ }
      if (token !== generation || !enabled()) return;
      if (
        estimate &&
        typeof estimate.quota === "number" &&
        estimate.quota > 0 &&
        estimate.quota - estimate.usage < bytes + PHOTO_RESERVE
      ) {
        full = true;
        warn();
        return;
      }

      const usage = await db.run(["photos", "meta"], "readwrite", async ({ photos, meta }) => {
        // Queue all reads while the transaction is active. Do not await unrelated
        // work inside this transaction, especially on mobile Safari.
        const [current, ...old] = await Promise.all([
          idb(meta.get("usage")), ...entries.map(({ job }) => idb(photos.get(job.id))),
        ]);
        if (token !== generation || !enabled() || current?.epoch !== epoch) return;
        const keys = validKeys();
        const savedAt = Date.now();
        let changed = false;
        entries.forEach(({ job, blob }, i) => {
          // Live lookup is allowed before the first catalog is available.
          if (keys && !keys.has(job.id)) return;
          photos.put({ key: job.id, owner: owner(), blob, byteSize: blob.size, savedAt });
          if (!old[i]) current.count++;
          current.bytes += blob.size - (old[i]?.byteSize || 0);
          changed = true;
        });
        if (!changed) return;
        meta.put(current, "usage");
        return current;
      });
      // db.run resolves only after the IndexedDB transaction has committed.
      if (usage && token === generation && enabled()) {
        stats(usage, true);
        publish("photos");
      }
    } catch (error) {
      if (token === generation && enabled()) warn(error);
    }
  }

  function finish(job, blob = null) {
    if (tasks.get(job.id) !== job) return;
    tasks.delete(job.id);
    job.resolve(blob);
  }

  async function download(jobs, controller) {
    const token = jobs[0].generation;
    const live = () => token === generation && enabled() && !controller.signal.aborted;
    if (!live()) return;

    const hits = await Promise.all(jobs.map(job => read(job.item)));
    if (!live()) return;
    const pending = [];
    jobs.forEach((job, i) => {
      if (hits[i]) finish(job, hits[i]);
      else pending.push(job);
    });
    if (!pending.length || navigator.onLine === false || full) return;

    const before = await usageRecord().catch(error => { warn(error); return null; });
    if (!live()) return;

    const items = JSON.stringify(pending.map(job => job.item));
    const data = await request({ action: "photos_batch", items }, accessKey, controller);
    if (!live()) return;
    if (data.photos.length !== pending.length) {
      throw problem("Incomplete thumbnail batch.", "PROTOCOL");
    }

    const entries = [];
    let changed = false, failed = 0;
    pending.forEach((job, i) => {
      const photo = data.photos[i];
      if (photo?.index !== i || photo.ok !== true) {
        if (photo?.index === i && photo.code === "CHANGED") changed = true;
        failed++;
        return;
      }
      try {
        entries.push({ job, blob: decodePhoto(photo, job.item) });
      } catch {
        failed++;
      }
    });

    if (before && live() && entries.length) {
      await save(entries, before.epoch, token);
    }
    if (!live()) return;

    for (const { job, blob } of entries) finish(job, blob);
    if (failed && !full) {
      const firstErr = data.photos.find(p => !p?.ok);
      patch({
        photoError: changed
          ? "A part photo changed. Refreshing the catalog."
          : `Photo cache error (${firstErr?.code || "DECODE"}): ${firstErr?.error || "Check Drive sharing."}`,
      });
    }
    if (changed) rejected(problem("A part photo changed.", "CHANGED"));
  }



  // Accumulate visible cache misses for one short window. A continuous scroll
  // cannot postpone the window indefinitely. Never send more than 15 items.
  function pump() {
    timer = null;
    for (let slot = 0; slot < PHOTO_LIMIT && queue.length; slot++) {
      if (occupied.has(slot)) continue;
      const jobs = queue.splice(0, PHOTO_BATCH_SIZE);
      const controller = new AbortController();
      occupied.set(slot, controller);
      const run = () => navigator.locks?.request ?
        navigator.locks.request(CACHE_DB + ":photo:" + slot,
          { signal: controller.signal }, () => download(jobs, controller)) : download(jobs, controller);
      Promise.resolve().then(run).catch(error => {
        if (jobs[0].generation !== generation || !enabled()) return;
        rejected(error);
        if (enabled() && !full) patch({ photoError: error.code === "PROTOCOL" || error.code === "ACTION" ?
          "Check the photos_batch web app deployment." : "Photo download failed. Retry when connected." });
      }).finally(() => {
        for (const job of jobs) finish(job);
        occupied.delete(slot);
        if (queue.length && timer === null) pump();
      });
    }
  }

  function ensure(items, { alreadyChecked = false } = {}) {
    return Promise.all(items.map(source => {
      const item = photoItem(source);
      if (!item || !enabled() || clearing) return null;
      const id = photoKey(item);
      if (tasks.has(id)) return tasks.get(id).promise;
      const job = { id, item, generation };
      job.promise = new Promise(resolve => { job.resolve = resolve; });
      tasks.set(id, job);
      // PartImage has already checked the disk before observing visibility.
      // Standalone ensure() callers still get an immediate warm-cache path.
      const checked = alreadyChecked ? Promise.resolve(null) : read(item);
      checked.then(blob => {
        if (tasks.get(id) !== job) return;
        if (blob || !enabled() || full || navigator.onLine === false) {
          finish(job, blob);
          return;
        }
        queue.push(job);
        if (timer === null) timer = setTimeout(pump, PHOTO_BATCH_DELAY);
      });
      return job.promise;
    }));
  }
  return { read, ensure, prune, clear, cancel, stats, inspect, forget,
    clearedElsewhere() { cancel(); full = false; patch({ photoError: "" }); void inspect(); } };
}


// A verified catalog is scoped to the endpoint and the key that downloaded it.
// The key itself is retained only in the existing session. A newly entered key
// cannot reveal the previous session's catalog by merely being nonempty.
async function cacheOwner(key) {
  const input = new TextEncoder().encode(CACHE_DB + "\n" + key);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function createCatalog(accessKey) {
  const db = cacheDatabase(), listeners = new Set();
  let active = false, owner = "", denied = false, memory = null, channel;
  let current = null, loading = null, nextAttempt = 0, serial = 0, lastRevision;
  let retryTimer, interval, memoryOnly = false;
  const replayJobs = new Set();
  let state = { count: 0, time: 0, syncing: false, hydrating: !!accessKey, error: "",
    photoCount: 0, photoBytes: 0, photoError: "", clearing: false };
  function patch(values) {
    if (!active) return;
    state = { ...state, ...values };
    listeners.forEach(fn => fn());
  }
  function publish(type) {
    try { if (active) channel?.postMessage(type); } catch { /* Optional across tabs. */ }
  }
  const enabled = () => active && !!accessKey && !denied && isEndpoint;
  const usable = () => enabled() && !!memory?.count;
  const photos = createPhotoCache({
    db, accessKey, owner: () => owner, enabled, validKeys: () => memory?.keys, patch, publish, rejected,
  });

  function install(index, meta) {
    memory = index;
    lastRevision = meta.revision;
    patch({ count: index.count, time: meta.time, error: "" });
  }
  function hint(error) {
    return error?.name === "QuotaExceededError" ?
      "Storage full. Clear photos to make room for the catalog." :
      "Local catalog storage unavailable. Use Sync Catalog to retry.";
  }

  async function hydrate() {
    if (!owner || !enabled() || memoryOnly) return;
    const version = serial;
    try {
      const stored = await db.run(["meta", "catalog"], "readonly", async ({ meta, catalog }) => {
        const snapshot = await idb(meta.get("snapshot"));
        if (!snapshot || snapshot.owner !== owner || snapshot.invalid) return null;
        if (snapshot.revision === lastRevision && memory) return { unchanged: true };
        const rows = await idb(catalog.index("position").getAll());
        if (rows.length !== snapshot.count || rows.some((r, i) => r.position !== i)) {
          throw problem("Incomplete catalog. Sync to restore it.", "CATALOG");
        }
        return { snapshot, rows };
      });
      if (!enabled() || serial !== version || stored?.unchanged) return;
      if (stored) install(buildIndex({ ...stored.snapshot, rows: stored.rows }), stored.snapshot);
      else {
        memory = null;
        lastRevision = undefined;
        patch({ count: 0, time: 0 });
      }
    } catch (error) { patch({ error: hint(error) }); }
  }

  function retrySoon() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (enabled()) void refresh(); }, 1200);
  }

  // Optimistic revision check: an older network response must never overwrite
  // a newer stock receipt, even if it was processed in another browser tab.
  async function refresh(manual = false) {
    if (!active || !accessKey || !isEndpoint || current || navigator.onLine === false) return;
    if (denied && !manual) return;
    const controller = new AbortController();
    current = controller;
    patch({ syncing: true, error: "" });
    nextAttempt = Date.now() + 60000;
    try {
      if (loading) await loading;
      if (!active || controller.signal.aborted) return;
      const start = serial;
      const before = owner && await db.run(["meta"], "readonly",
        ({ meta }) => idb(meta.get("snapshot"))).catch(() => null);
      const data = await request({ action: "sync_all", includeIndex: "1" }, accessKey, controller);
      if (!active || controller.signal.aborted) return;
      const built = buildIndex(data);
      if (serial !== start) { retrySoon(); return; }
      denied = false;
      const snapshot = { owner, revision: makeId(), count: data.rows.length, time: Date.now(),
        syncedAt: data.syncedAt, index: data.index };
      try {
        if (!owner) throw new Error("Storage disabled");
        const usage = await db.run(["meta", "catalog", "photos"], "readwrite", async stores => {
          const { meta, catalog } = stores;
          const previous = await idb(meta.get("snapshot"));
          if (serial !== start || !active || previous?.revision !== before?.revision) return null;
          catalog.clear();
          data.rows.forEach((row, position) => catalog.put({ ...row, position }));
          meta.put(snapshot, "snapshot");
          const valid = previous && previous.owner !== owner ? new Set() : built.keys;
          return photos.prune(valid, stores);
        });
        if (!active) return;
        if (!usage) { await hydrate(); if (serial !== start || !usable()) retrySoon(); return; }
        memoryOnly = false;
        photos.stats(usage);
        publish("catalog");
        if (serial !== start) { await hydrate(); retrySoon(); return; }
        install(built, snapshot);
      } catch (error) {
        if (active && serial === start) {
          install(built, snapshot);
          memoryOnly = true;
          patch({ error: hint(error) + " Using a memory-only copy." });
        }
      }
    } catch (error) {
      if (active && current === controller) {
        rejected(error);
        patch({ error: error.message || "Catalog sync failed. Retry later." });
      }
    } finally {
      if (current === controller) {
        current = null;
        patch({ syncing: false });
      }
    }
  }

  function auto() {
    if (!enabled() || document.hidden || navigator.onLine === false || loading || current) return;
    const now = Date.now(), age = now - state.time;
    if (now >= nextAttempt && (!memory?.count || age >= CATALOG_TTL || age < 0)) void refresh();
  }
  async function resume() {
    if (!active || document.hidden) return;
    if (!loading && !current) await hydrate();
    if (enabled()) { nextAttempt = 0; auto(); }
  }

  // If disk writes fail, never reload an older balance over a confirmed one.
  // A stale disk copy may be discarded without touching either write queue.
  function markDiskStale() {
    if (!owner) return;
    void db.run(["meta"], "readwrite", async ({ meta }) => {
      const info = await idb(meta.get("snapshot"));
      if (info?.owner !== owner) return false;
      meta.delete("snapshot");
      return true;
    }).then(changed => { if (changed) publish("catalog"); }).catch(() => {});
  }

  function invalidate(reason, auth = false) {
    if (!active) return;
    serial++;
    memory = null;
    lastRevision = undefined;
    if (auth) {
      denied = true;
      current?.abort();
      photos.cancel();
    }
    patch({ count: 0, time: 0, error: reason });
    if (owner) {
      void db.run(["meta"], "readwrite", async ({ meta }) => {
        const info = await idb(meta.get("snapshot"));
        if (info?.owner === owner) meta.put({ ...info, revision: makeId(), invalid: true }, "snapshot");
      }).then(() => publish("catalog")).catch(() => {});
    }
    if (!auth) retrySoon();
  }
  function rejected(error) {
    if (!enabled()) return;
    if (error.code === "AUTH") invalidate("Check the scanner access key.", true);
    else if (["CHANGED", "STOCK"].includes(error.code)) invalidate("Inventory changed. Refreshing the catalog.");
  }

  // Patch memory immediately and persist only the affected rows. The stock
  // operation is already confirmed by Sheets. Cache errors cannot requeue it.
  function confirmed(changes) {
    if (!enabled() || !changes.length) return;
    if (loading && !memory) {
      // A background retry can be acknowledged during startup hydration.
      void loading.then(() => { if (enabled()) confirmed(changes); });
      return;
    }
    serial++;
    const snapshotRevision = makeId();
    if (memory && !memory.patch(changes)) {
      invalidate("Inventory changed. Refreshing the catalog.");
      return;
    }
    if (!owner) return;
    if (memoryOnly) { markDiskStale(); return; }
    void db.run(["meta", "catalog"], "readwrite", async ({ meta, catalog }) => {
      const info = await idb(meta.get("snapshot"));
      if (!info || info.owner !== owner || info.invalid) return null;
      const stored = await Promise.all(changes.map(x => idb(catalog.get([Number(x.sheetId), Number(x.row)]))));
      const invalid = stored.some((row, i) => !sameTarget(row, changes[i]) ||
        row.qtyIndex < 0 || !isNonnegativeInt(changes[i].quantity));
      if (!invalid) stored.forEach((row, i) => catalog.put(withQuantity(row, changes[i].quantity)));
      meta.put({ ...info, revision: snapshotRevision, invalid }, "snapshot");
      return { invalid, prior: info.revision };
    }).then(result => {
      if (!active || !result) return;
      publish("catalog");
      if (result.invalid) { invalidate("Rechecking the stock location."); return; }
      if (result.prior === lastRevision && memory) lastRevision = snapshotRevision;
      else void hydrate();
    }).catch(error => {
      if (!active) return;
      memoryOnly = true;
      markDiskStale();
      patch({ error: hint(error) + " Using a memory-only copy." });
    });
  }

  function received(receipts) {
    if (!enabled()) return;
    const fresh = new Map(), replays = new Map();
    for (const r of receipts) {
      if (r.logOnly) continue;
      if (r.replayed) replays.set(destinationKey(r), r);
      else fresh.set(destinationKey(r), { ...r, quantity: r.after });
    }
    confirmed([...fresh.values()]);
    for (const id of fresh.keys()) replays.delete(id);
    if (!replays.size) return;
    // A replay's "after" is historical. Re-read the current balance without
    // delaying the queue or reapplying a delta, even if the part has moved.
    const version = serial, job = new AbortController();
    replayJobs.add(job);
    const skus = [...new Set([...replays.values()].map(r => r.sku))];
    void batchLookup(skus, accessKey, job).then(choices => {
      if (!enabled()) return;
      if (version !== serial) { retrySoon(); return; }
      const actual = [...replays.values()].map(x => choices.get(x.sku)?.find(r => sameTarget(r, x)));
      if (actual.some(x => !x || x.stockIssue)) invalidate("Rechecking a previously recorded delivery.");
      else confirmed(actual);
    }).catch(error => {
      if (!enabled()) return;
      if (error.code === "AUTH") rejected(error);
      else invalidate("Sync again to check the current stock.");
    }).finally(() => replayJobs.delete(job));
  }

  function start() {
    active = true;
    if (!accessKey || !isEndpoint) return;
    try {
      channel = new BroadcastChannel(CACHE_DB);
      channel.onmessage = ({ data }) => {
        if (!active) return;
        if (data === "catalog") {
          void hydrate().then(auto);
          void photos.inspect();
        } else if (data === "clear") photos.clearedElsewhere();
        else if (data === "photos") void photos.inspect();
      };
    } catch { /* The foreground refresh also checks for other tabs' changes. */ }
    loading = (async () => {
      try {
        owner = await cacheOwner(accessKey);
        if (active) await Promise.all([hydrate(), photos.inspect()]);
      } catch (error) { patch({ error: hint(error) }); }
    })().finally(() => {
      loading = null;
      if (!active) return;
      patch({ hydrating: false });
      auto();
    });
    window.addEventListener("online", resume);
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", resume);
    interval = setInterval(auto, 30000);
  }
  function close() {
    active = false;
    current?.abort();
    photos.cancel();
    replayJobs.forEach(controller => controller.abort());
    clearTimeout(retryTimer);
    clearInterval(interval);
    channel?.close();
    window.removeEventListener("online", resume);
    window.removeEventListener("pageshow", resume);
    document.removeEventListener("visibilitychange", resume);
    db.close();
  }

  async function lookup(fields, key, controller) {
    if (accessKey === key && loading) await loading;
    if (accessKey === key && usable()) return memory.lookup(fields);
    if (navigator.onLine === false) throw problem("No saved catalog. Connect to look up parts.", "NETWORK");
    try { return await request(fields, key, controller); }
    catch (error) { if (accessKey === key) rejected(error); throw error; }
  }
  async function batch(skus, controller) {
    if (loading) await loading;
    if (usable()) return memory.batch(skus);
    try { return await batchLookup(skus, accessKey, controller); }
    catch (error) { rejected(error); throw error; }
  }
  return {
    start, close, refresh, lookup, batch, confirmed, received, rejected, usable, photos,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    snapshot: () => state,
  };
}

function useCatalog(key) {
  const service = useMemo(() => createCatalog(key), [key]);
  useEffect(() => {
    // The initial StrictMode cleanup cancels the throwaway start.
    const timer = setTimeout(service.start, 0);
    return () => { clearTimeout(timer); service.close(); };
  }, [service]);
  return service;
}


function validReceipt(data, items) {
  if (!Array.isArray(data.receipts) || data.receipts.length !== items.length) return false;
  let applied = 0, loggedOnly = 0, replayed = 0;
  for (let i = 0; i < items.length; i++) {
    const x = items[i], r = data.receipts[i];
    if (!r || r.eventId !== x.eventId || r.sku !== x.sku || r.delta !== x.delta ||
        r.capturedAt !== x.capturedAt || r.reason !== "Restock" || r.logOnly !== !!x.logOnly ||
        typeof r.replayed !== "boolean") return false;
    if (x.logOnly) {
      if (r.before !== null || r.after !== null || targetFields.some(k => k in r)) return false;
    } else if (targetFields.some(k => r[k] !== x[k]) || !isNonnegativeInt(r.before) ||
        !isNonnegativeInt(r.after) || r.before + x.delta !== r.after) return false;
    if (r.replayed) replayed++;
    else if (r.logOnly) loggedOnly++;
    else applied++;
  }
  return data.applied === applied && data.loggedOnly === loggedOnly && data.replayed === replayed;
}

function summarize(items) {
  const units = items.reduce((n, x) => n + (x.logOnly ? 0 : x.delta), 0);
  const logged = items.filter(x => x.logOnly).length;
  return [units && "+" + units + (units === 1 ? " unit" : " units"), logged && logged + " log only"]
    .filter(Boolean).join(" · ");
}

// Each confirmed slip has its own immutable payload. The v2.5 queue can only send Add.
async function deliver(item, key, controller, receiving) {
  if (receiving) {
    if (!validBatch(item.items)) throw problem("Check the stored restock before syncing.", "STORAGE");
    const data = await request({ action: "batch_restock", items: JSON.stringify(item.items) }, key, controller);
    if (!validReceipt(data, item.items)) {
      throw problem("Unmatched restock receipt. Retry with the same IDs.", "PROTOCOL");
    }
    return data.receipts;
  }
  const { eventId, sku, capturedAt } = item;
  const data = await request({ action: "add", sku, eventId, capturedAt }, key, controller);
  if (data.added !== true || data.eventId !== eventId || data.capturedAt !== capturedAt) {
    throw problem("Unmatched receipt. Check deployment.", "PROTOCOL");
  }
}

// Keep the original database and index unchanged for older clients. Only the
// receiving database has a drafts store. The sync loop NEVER sends drafts.
function queueStore(mode, run, scope = SCOPE) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(scope, 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore("pending", { keyPath: "seq", autoIncrement: true });
      store.createIndex("eventId", "eventId", { unique: true });
      if (scope === RECEIVING) open.result.createObjectStore("drafts", { keyPath: "id" });
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      const stores = scope === RECEIVING ? ["pending", "drafts"] : ["pending"];
      let tx;
      try {
        tx = db.transaction(stores, mode);
        const result = run(tx.objectStore("pending"), scope === RECEIVING ? tx.objectStore("drafts") : null);
        tx.oncomplete = () => { db.close(); resolve(result()); };
        tx.onabort = () => { db.close(); reject(tx.error || new Error("Queue aborted.")); };
      } catch (error) {
        try { tx?.abort(); } catch { /* Already finished. */ }
        db.close();
        reject(error);
      }
    };
  });
}

function snapshot(scope) {
  return queueStore("readonly", (store, drafts) => {
    const count = store.count(), first = store.openCursor(), saved = drafts?.getAll();
    return () => ({ count: count.result, item: first.result?.value, drafts: saved?.result || [] });
  }, scope);
}

// A revision check prevents a second tab from confirming an edited or deleted draft.
// Moving a draft into the queue is a single transaction, completed before any POST.
async function storeSlip(draft, lines, items) {
  if (items && !validBatch(items)) throw problem("Check all quantities and destinations.", "BATCH");
  const id = draft?.id || makeId();
  const saved = lines && { id, revision: makeId(), lines: lines.map(({ sku, amount, eventId, capturedAt, unsure }) =>
    ({ sku, amount, eventId, capturedAt, unsure })) };
  const written = await queueStore("readwrite", (store, drafts) => {
    let changed = false;
    function write() {
      if (items) store.add({ eventId: id, items });
      if (items || !saved) drafts.delete(id);
      else drafts.put(saved);
      changed = true;
    }
    if (!draft) write();
    else {
      const read = drafts.get(id);
      read.onsuccess = () => { if (read.result?.revision === draft.revision) write(); };
    }
    return () => changed;
  }, RECEIVING);
  if (!written) throw problem("This draft changed in another tab. Reopen the queue.", "STALE");
  return id;
}

function finishItem(item, scope, rejected) {
  return queueStore("readwrite", (store, drafts) => {
    const read = store.get(item.seq);
    read.onsuccess = () => {
      if (read.result?.eventId !== item.eventId) return;
      if (rejected) {
        // Only a verified business rejection may return a slip for editing.
        drafts.add({ id: item.eventId, revision: makeId(), warning: rejected,
          lines: item.items.map(({ sku, delta, eventId, capturedAt }) =>
            ({ sku, amount: String(delta), eventId, capturedAt })) });
      }
      store.delete(item.seq);
    };
    return () => undefined;
  }, scope);
}

function useSync(key, beep, confirmed, cache, scope = SCOPE) {
  const receiving = scope === RECEIVING;
  const [status, set] = useState({ count: null, drafts: [], phase: "idle" });
  const wake = useRef(() => {});
  const retry = useCallback(() => wake.current(true), []);
  const notify = useCallback(() => wake.current(false), []);

  useEffect(() => {
    let stopped = false, busy = false, paused = false, rerun = false;
    let timer, retryAt = 0, failures = 0, controller, channel, readVersion = 0;
    const patch = update => { if (!stopped) set(prev => ({ ...prev, ...update })); };
    const inspect = async () => {
      const version = ++readVersion;
      const info = await snapshot(scope);
      if (version === readVersion) patch({ count: info.count, head: info.item, drafts: info.drafts });
      return info.item;
    };
    function kick(force = false) {
      if (stopped) return;
      if (force) { paused = false; retryAt = 0; }
      if (busy || (!force && (paused || Date.now() < retryAt))) {
        if (busy) rerun = true;
        inspect().catch(() => patch({ count: null }));
        return;
      }
      void drain();
    }
    async function drain() {
      busy = true;
      clearTimeout(timer);
      try {
        while (!stopped) {
          const item = await inspect();
          if (stopped) return;
          if (!item) {
            failures = 0;
            patch({ phase: "idle", error: "" });
            return;
          }
          if (!key) { patch({ phase: "key", error: "Enter the scanner key to sync." }); return; }
          if (navigator.onLine === false) {
            patch({ phase: "offline", error: "Saved on device. Waiting for internet." });
            timer = setTimeout(() => kick(true), 30000);
            return;
          }
          patch({ phase: "syncing", error: "" });
          controller = new AbortController();
          try {
            const receipts = await deliver(item, key, controller, receiving);
            if (!stopped && receipts) {
              try { cache.received(receipts); } catch { /* A cache failure cannot undo a receipt. */ }
            }
          } catch (error) {
            if (stopped) return;
            cache.rejected(error);
            if (!receiving || !error.rejectedByServer || error.retryable ||
                !["CHANGED", "STOCK"].includes(error.code) ||
                !item.items.some(x => x.eventId === error.eventId && x.sku === error.sku)) throw error;
            const warning = error.sku + " · " + error.message;
            await finishItem(item, scope, warning);
            if (stopped) return;
            confirmed(item.eventId, warning);
            channel?.postMessage({ confirmedId: item.eventId, warning });
            beep("error");
            continue;
          }
          if (stopped) return;
          await finishItem(item, scope);
          if (stopped) return;
          failures = 0;
          patch({ last: item, error: "" });
          confirmed(item.eventId);
          beep("saved");
          channel?.postMessage({ confirmedId: item.eventId });
        }
      } catch (error) {
        if (stopped) return;
        const message = error.retryable === undefined ? "Cannot read local queue. Check browser storage." : error.message;
        if (error.retryable) {
          const delay = Math.min(60000, 2000 * 2 ** failures++);
          retryAt = Date.now() + delay;
          patch({ phase: "waiting", error: message + " Retrying automatically." });
          timer = setTimeout(() => kick(true), delay);
          if (failures === 1) beep("error");
        } else {
          paused = true;
          patch({ phase: "paused", error: message });
          beep("error");
        }
      } finally {
        busy = false;
        if (rerun && !stopped) { rerun = false; kick(); }
      }
    }
    // A second tab may deliver the same item. The server lock + ID makes replays harmless.
    try {
      channel = new BroadcastChannel(scope);
      channel.onmessage = ({ data }) => {
        if (data?.confirmedId) confirmed(data.confirmedId, data.warning);
        kick();
      };
    } catch { /* Optional cross-tab refresh. */ }
    wake.current = force => { kick(force); if (!force) channel?.postMessage("changed"); };
    const resume = () => { if (!document.hidden) kick(true); };
    window.addEventListener("online", resume);
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", resume);
    kick();
    return () => {
      stopped = true;
      wake.current = () => {};
      clearTimeout(timer);
      controller?.abort();
      channel?.close();
      window.removeEventListener("online", resume);
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [key, beep, confirmed, cache, scope, receiving]);
  return { ...status, retry, notify };
}

function useFeedback() {
  const context = useRef(null);
  const [muted, setMuted] = useState(() => {
    try { return localStorage.getItem("sku:muted") === "true"; } catch { return false; }
  });
  const silent = useRef(muted);
  const unlock = useCallback(() => {
    if (silent.current) return;
    try {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio || context.current?.state === "running") return;
      if (!context.current || context.current.state === "closed") context.current = new Audio();
      const ctx = context.current;
      if (ctx.state !== "running") ctx.resume().catch(() => {});
      // Start a silent buffer during the same tap for WebKit audio unlocking.
      const source = ctx.createBufferSource();
      source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      source.connect(ctx.destination);
      source.start();
    } catch { /* Feedback must never interrupt a scan. */ }
  }, []);
  const beep = useCallback(kind => {
    const ctx = context.current;
    if (silent.current || ctx?.state !== "running" || document.hidden) return;
    try {
      const tone = ctx.createOscillator(), volume = ctx.createGain(), t = ctx.currentTime;
      const length = kind === "error" ? 0.19 : 0.105;
      tone.frequency.value = kind === "error" ? 220 : 880;
      volume.gain.setValueAtTime(0, t);
      volume.gain.linearRampToValueAtTime(0.12, t + 0.008);
      volume.gain.exponentialRampToValueAtTime(0.0001, t + length);
      tone.connect(volume).connect(ctx.destination);
      tone.start(t);
      tone.stop(t + length + 0.01);
    } catch { /* Optional. */ }
  }, []);
  function toggle() {
    silent.current = !silent.current;
    setMuted(silent.current);
    try { localStorage.setItem("sku:muted", String(silent.current)); } catch { /* Optional. */ }
    if (!silent.current) unlock();
  }
  useEffect(() => () => {
    context.current?.close().catch(() => {});
    context.current = null;
  }, []);
  return { muted, toggle, beep, unlock };
}

function drawTarget(video, box, canvas) {
  if (!video || !box || !canvas || video.readyState < 2 || video.paused || document.hidden) {
    throw problem("Camera not ready. Try again or enter the SKU.", "CAMERA");
  }
  const v = video.getBoundingClientRect(), b = box.getBoundingClientRect();
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h || !v.width || !v.height || !b.width || !b.height) {
    throw problem("Wait for the camera to start.", "CAMERA");
  }
  // Centered cover. The target outline is drawn OUTSIDE this borderless rectangle.
  const scale = Math.max(v.width / w, v.height / h);
  const x = (b.left - v.left + (w * scale - v.width) / 2) / scale;
  const y = (b.top - v.top + (h * scale - v.height) / 2) / scale;
  const sw = b.width / scale, sh = b.height / scale;
  canvas.width = Math.max(1, Math.round(sw));
  canvas.height = Math.max(1, Math.round(sh));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw problem("Cannot capture. Enter the SKU manually.", "CAMERA");
  ctx.drawImage(video, x, y, sw, sh, 0, 0, canvas.width, canvas.height);
}

function deadline(job, ms) {
  let timer;
  return Promise.race([job, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("OCR timed out")), ms);
  })]).finally(() => clearTimeout(timer));
}

function useReader() {
  const slot = useRef(null);
  const [state, setState] = useState("starting");
  const reset = useCallback(() => {
    const old = slot.current;
    slot.current = null;
    old?.worker?.terminate().catch(() => {});
  }, []);
  const start = useCallback(() => {
    if (slot.current) return slot.current.ready;
    setState("starting");
    const entry = {};
    slot.current = entry;
    const init = new Promise((resolve, reject) => {
      createWorker("eng", 1, { errorHandler: reject }).then(async worker => {
        if (slot.current !== entry) {
          await worker.terminate();
          throw new Error("Reader closed");
        }
        entry.worker = worker;
        await worker.setParameters({
          tessedit_char_whitelist: "0123456789#",
          tessedit_pageseg_mode: PSM.SINGLE_LINE,
        });
        resolve(worker);
      }).catch(reject);
    });
    entry.ready = deadline(init, 45000).then(worker => {
      if (slot.current === entry) setState("ready");
      return worker;
    }).catch(error => {
      if (slot.current === entry) { reset(); setState("error"); }
      throw error;
    });
    return entry.ready;
  }, [reset]);

  useEffect(() => {
    // Defer a tick so the StrictMode development cleanup cancels its first setup.
    const timer = setTimeout(() => start().catch(() => {}), 0);
    return () => { clearTimeout(timer); reset(); };
  }, [reset, start]);

  async function read(canvas, restock = false) {
    const ready = start();
    const entry = slot.current;
    try {
      const worker = await ready;
      if (slot.current !== entry) throw new Error("Reader changed");
      // Per-job overrides are restored by Tesseract after recognition. Request
      // geometry only for slips. Empty whitelist keeps dots, slashes and letters.
      const job = restock ? worker.recognize(canvas, {
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK, tessedit_char_whitelist: "",
      }, { blocks: true, text: true }) : worker.recognize(canvas, {
        tessedit_pageseg_mode: PSM.SINGLE_LINE, tessedit_char_whitelist: "0123456789#",
      });
      const { data } = await deadline(job, restock ? 30000 : 15000);
      return data;
    } catch {
      if (slot.current === entry) { reset(); setState("error"); }
      throw problem("Reader unavailable. Retry OCR or use manual entry.", "OCR");
    }
  }
  return { state, read, retry: () => start().catch(() => {}) };
}

function useCamera(videoRef) {
  const [cycle, setCycle] = useState(0);
  const [state, setState] = useState("starting");
  const [light, setLight] = useState(null);
  const [changing, setChanging] = useState(false);
  const track = useRef(null);
  const restart = () => setCycle(n => n + 1);

  useEffect(() => {
    const video = videoRef.current;
    let active = true, generation = 0, stream, slow;
    function stop() {
      generation++;
      clearTimeout(slow);
      track.current = null;
      stream?.getTracks().forEach(t => {
        t.onended = t.onmute = t.onunmute = null;
        t.stop();
      });
      stream = null;
      video.srcObject = null;
    }
    async function start() {
      stop();
      if (!active || document.hidden) return;
      const id = generation;
      setLight(null);
      setChanging(false);
      setState("starting");
      if (!navigator.mediaDevices?.getUserMedia) { setState("unavailable"); return; }
      try {
        const next = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
        });
        if (!active || id !== generation) { next.getTracks().forEach(t => t.stop()); return; }
        stream = next;
        const current = next.getVideoTracks()[0];
        track.current = current;
        current.onmute = () => { if (current === track.current) setState("stopped"); };
        current.onunmute = () => { if (current === track.current && !video.paused) setState("ready"); };
        current.onended = () => {
          if (current === track.current) { stop(); setLight(null); setState("stopped"); }
        };
        video.muted = true;
        video.srcObject = stream;
        slow = setTimeout(() => {
          if (current === track.current && (video.paused || video.readyState < 2)) setState("stopped");
        }, 8000);
        await video.play();
        if (!active || id !== generation) return;
        clearTimeout(slow);
        setState(current.muted ? "stopped" : "ready");
        try {
          const caps = current.getCapabilities?.();
          if (caps?.torch === true || (Array.isArray(caps?.torch) && caps.torch.includes(true))) {
            setLight(Boolean(current.getSettings?.().torch));
          }
        } catch { /* No reliable torch capability. */ }
      } catch (error) {
        if (!active || id !== generation) return;
        stop();
        setLight(null);
        setState(error.name === "NotAllowedError" ? "denied" : "stopped");
      }
    }
    function suspend() { stop(); setLight(null); setState("starting"); }
    function visibility() { if (document.hidden) suspend(); else start(); }
    function restore(e) { if (e.persisted && !document.hidden && !stream) start(); }
    function paused() { if (active && !document.hidden && stream && video.paused) setState("stopped"); }
    function playing() { if (active && stream && !video.paused) setState("ready"); }
    const timer = setTimeout(start, 0);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", restore);
    video.addEventListener("pause", paused);
    video.addEventListener("playing", playing);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", restore);
      video.removeEventListener("pause", paused);
      video.removeEventListener("playing", playing);
      stop();
    };
  }, [cycle, videoRef]);

  async function toggle() {
    const current = track.current;
    if (!current || light === null || changing) return;
    setChanging(true);
    try {
      const desired = !light;
      await current.applyConstraints({ advanced: [{ torch: desired }] });
      if (track.current !== current) return;
      // Some browsers silently ignore unsupported advanced constraints.
      const actual = current.getSettings?.().torch;
      if (typeof actual === "boolean" && actual !== desired) throw new Error("Torch not applied");
      setLight(desired);
    } catch {
      if (track.current === current) {
        // Restarting releases the hardware if a browser fails to turn its light off.
        if (light) restart();
        setLight(null);
        throw problem("Flashlight unavailable on this camera.", "TORCH");
      }
    } finally {
      if (track.current === current) setChanging(false);
    }
  }
  return { state, restart, toggle, changing, light };
}

function Icon({ name, size = 22 }) {
  const paths = {
    scan: "M3 8V4h5m8 0h5v4M3 16v4h5m8 0h5v-4M3 12h18",
    search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
    plus: "M12 4v16M4 12h16",
    volume: "M3 9h4l5-4v14l-5-4H3zM16 8q4 4 0 8M19 5q6 7 0 14",
    mute: "M3 9h4l5-4v14l-5-4H3zM16 9l6 6m0-6-6 6",
    flash: "M14 2 4 14h7l-1 8 10-12h-7z",
    external: "M13 4h7v7m0-7L10 14M9 5H4v15h15v-5",
    close: "M5 5l14 14M19 5 5 19",
    arrow: "M3 12h18m-7-7 7 7-7 7",
    sync: "M3 11a9 9 0 0 1 16-5l2 3m0-5v5h-5M21 13a9 9 0 0 1-16 5l-2-3m0 5v-5h5",
    back: "M3 12l6-8h12v16H9zM12 9l6 6m0-6-6 6",
    image: "M3 4h18v16H3zM3 16l5-5 4 4 3-3 6 6M16 8h.01",
    pad: "M5 4h1m6 0h1m6 0h1M5 10h1m6 0h1m6 0h1M5 16h1m6 0h1m6 0h1M12 21h1",
  };
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

// Native modal focus containment, Escape handling and return-to-trigger focus.
function Panel({ title, close, children, onKeyDown, locked = false, headerAction, focusRef }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog.open) dialog.showModal();
    if (focusRef?.current) {
      focusRef.current.focus({ preventScroll: true });
      focusRef.current.scrollIntoView({ block: "center" });
    }
    return () => dialog.close();
  }, [focusRef]);
  return (
    <dialog ref={ref} className="sku-panel" aria-labelledby="sku-panel-title" onKeyDown={onKeyDown}
      onCancel={e => { e.preventDefault(); if (!locked) close(); }}>
      <div className="sku-panel-head">
        <h2 id="sku-panel-title">{title}</h2>
        {headerAction}
        <button type="button" className="sku-icon" disabled={locked} onClick={close} aria-label="Close"><Icon name="close" /></button>
      </div>
      {children}
    </dialog>
  );
}

function Actions({ busy, disabled, run }) {
  return <div className="sku-actions">
    <button type="button" className="sku-primary" disabled={disabled} onClick={() => run("find")}>
      <Icon name="search" />{busy === "find" ? "Finding…" : "Find SKU"}
    </button>
    <button type="button" className="sku-primary sku-add sku-restock" disabled={disabled} onClick={() => run("restock")}>
      <Icon name="plus" />{busy === "restock" ? "Reading…" : "Restock"}
    </button>
  </div>;
}

function Keypad({ initial = "", note, busy, close, run, error, onAdd, startBatch }) {
  const [value, setValue] = useState(initial);
  const digit = d => { if (!busy) setValue(v => v.length < 5 ? v + d : v); };
  const back = () => { if (!busy) setValue(v => v.slice(0, -1)); };
  return <Panel title={onAdd ? "Add SKU manually" : note ? "Check the digits" : "Manual entry"} close={close} onKeyDown={e => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (/^[0-9]$/.test(e.key)) { e.preventDefault(); digit(e.key); }
      if (e.key === "Backspace") { e.preventDefault(); back(); }
    }}>
    <div className="sku-pad">
      <p className="sku-hint" role="status">{error || note || "Enter all five digits, including leading zeros."}</p>
      <output aria-label="SKU" aria-live="polite">{value.padEnd(5, "–")}</output>
      <div className="sku-keys">
        {"123456789".split("").map(d => <button type="button" key={d} disabled={!!busy} onClick={() => digit(d)}>{d}</button>)}
        <button type="button" className="sku-clear" disabled={!!busy} onClick={() => setValue("")}>Clear</button>
        <button type="button" disabled={!!busy} onClick={() => digit("0")}>0</button>
        <button type="button" disabled={!!busy} aria-label="Delete digit" onClick={back}><Icon name="back" /></button>
      </div>
      {onAdd ? <button type="button" className="sku-primary" disabled={!DIGITS.test(value)}
        onClick={() => onAdd(value)}>Add to review</button> :
        <Actions busy={busy} disabled={!!busy || !DIGITS.test(value)} run={action => run(action, value)} />}
      {startBatch && <button type="button" disabled={!!busy || (!!value && !DIGITS.test(value))}
        onClick={() => startBatch(value)}>Start a manual batch</button>}
    </div>
  </Panel>;
}

const STOCK_TICKET = SCOPE + ":adjust:v1";
const PRESETS = { Repair: [-1], "Order Shipped": [-1, -2, -3], Restock: [1, 5, 10] };
const REASONS = Object.keys(PRESETS);
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const isNonnegativeInt = n => Number.isSafeInteger(n) && n >= 0;
const signed = n => (n > 0 ? "+" : "−") + Math.abs(n);

function validDelta(delta, reason) {
  return Number.isSafeInteger(delta) && delta !== 0 && Math.abs(delta) <= MAX_DELTA &&
    REASONS.includes(reason) && (reason === "Restock" ? delta > 0 : delta < 0);
}

function validTicket(t) {
  return t?.action === "adjust" && typeof t.sku === "string" && DIGITS.test(t.sku) &&
    validDelta(t.delta, t.reason) && typeof t.sheetName === "string" && !!t.sheetName.trim() &&
    isNonnegativeInt(t.sheetId) && Number.isSafeInteger(t.row) && t.row > 1 &&
    typeof t.binSnapshot === "string" && typeof t.eventId === "string" && UUID4.test(t.eventId) &&
    typeof t.capturedAt === "string" && Number.isFinite(Date.parse(t.capturedAt)) &&
    new Date(t.capturedAt).toISOString() === t.capturedAt;
}

function readTicket() {
  try {
    const t = JSON.parse(sessionStorage.getItem(STOCK_TICKET));
    if (!validTicket(t)) return null;
    const { action, sku, sheetName, sheetId, row, binSnapshot, delta, reason, eventId, capturedAt } = t;
    return { action, sku, sheetName, sheetId, row, binSnapshot, delta, reason, eventId, capturedAt };
  } catch { return null; }
}

// Adjustments require an explicit online tap. The ticket is only for a manual,
// same-ID retry after an ambiguous HTTP outcome. It never enters the Add queue.
function useStock(accessKey, beep, cache) {
  const [pending, setPending] = useState(readTicket);
  const [saving, setSaving] = useState(false);
  const gate = useRef(null);
  const lastTap = useRef(-Infinity);
  useEffect(() => () => { gate.current?.abort(); gate.current = null; }, []);

  async function send(event) {
    if (gate.current) return null;
    if (!pending && performance.now() - lastTap.current < 320) return null;
    if (!validTicket(event)) {
      beep("error");
      throw problem("Check the part, reason and quantity before adjusting.", "ADJUST");
    }
    if (pending && pending !== event) {
      throw problem("Resolve the last stock change first.", "PENDING");
    }
    if (!accessKey || !isEndpoint || !navigator.onLine) {
      beep("error");
      throw problem(!accessKey ? "Connect with your scanner key." :
        !isEndpoint ? "Check the /exec URL." : "Stock changes need internet.", "OFFLINE");
    }
    const controller = new AbortController();
    lastTap.current = performance.now();
    gate.current = controller;
    setSaving(true);
    function clear() {
      try { sessionStorage.removeItem(STOCK_TICKET); } catch { /* A replay is safe. */ }
      setPending(null);
    }
    try {
      try { sessionStorage.setItem(STOCK_TICKET, JSON.stringify(event)); }
      catch { throw problem("Session storage unavailable. No change sent.", "STORAGE"); }
      setPending(event);
      const data = await request(event, accessKey, controller);
      if (gate.current !== controller) return null;
      if (data.adjusted !== true || data.eventId !== event.eventId || data.capturedAt !== event.capturedAt ||
          data.row !== event.row || data.sheetName !== event.sheetName ||
          data.delta !== event.delta || data.reason !== event.reason ||
          !validDelta(data.delta, data.reason) || !isNonnegativeInt(data.before) || !isNonnegativeInt(data.after) ||
          data.before + event.delta !== data.after || typeof data.replayed !== "boolean" ||
          (data.replayed === true ? data.quantity !== null && !isNonnegativeInt(data.quantity) : data.quantity !== data.after)) {
        throw problem("Unmatched stock receipt.", "PROTOCOL", true);
      }
      clear();
      try { cache.confirmed([{ ...event, quantity: data.quantity }]); }
      catch { /* The verified receipt is independent of browser storage. */ }
      beep("saved");
      return data;
    } catch (error) {
      if (gate.current !== controller) return null;
      if (error.code === "NEGATIVE") cache.confirmed([{ ...event, quantity: error.quantity }]);
      else cache.rejected(error);
      // A transport failure is ambiguous. Never manufacture a replacement event ID.
      // An explicit business rejection (after the ID check) cannot have committed.
      if (error.rejectedByServer && !error.retryable &&
          (!pending || ["CHANGED", "STOCK", "NEGATIVE", "CONFLICT"].includes(error.code))) clear();
      beep("error");
      throw error;
    } finally {
      if (gate.current === controller) {
        gate.current = null;
        setSaving(false);
      }
    }
  }
  return { send, saving, pending };
}

function Recovery({ stock, close, done, online }) {
  const [error, setError] = useState("");
  const event = stock.pending;
  async function retry() {
    try {
      const receipt = await stock.send(event);
      if (receipt) done(receipt);
    } catch (err) { setError(err.message); }
  }
  return <Panel title="Check stock change" close={close} locked={stock.saving}>
    <div className="sku-stack">
      {event && <>
        <strong>{event.sku} · {signed(event.delta)} · {event.reason}</strong>
        <span>{event.sheetName} · Row {event.row}</span>
        <small>Event {event.eventId}</small>
        <p>Confirmation is missing. Retrying uses the same ID and applies this change if it was never saved.</p>
        {!online && <p className="sku-warn">Connect to check this change.</p>}
        <button type="button" className="sku-primary" onClick={retry} disabled={stock.saving || !online}>
          {stock.saving ? "Checking…" : "Retry same change"}
        </button>
      </>}
      {error && <p className="sku-bad" role="alert">{error}</p>}
      <button type="button" onClick={close} disabled={stock.saving}>Back to scanner</button>
    </div>
  </Panel>;
}

function catalogAge(time) {
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
  if (minutes < 1) return "Synced just now";
  if (minutes < 60) return "Synced " + minutes + "m ago";
  if (minutes < 1440) return "Synced " + Math.floor(minutes / 60) + "h ago";
  return "Synced " + Math.floor(minutes / 1440) + "d ago";
}

function CatalogStatus({ compact = false, hasKey, online }) {
  const service = useContext(CatalogContext);
  const info = useSyncExternalStore(service.subscribe, service.snapshot);
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 30000);
    return () => clearInterval(timer);
  }, []);
  const { count, time, syncing, hydrating, error, photoCount, photoBytes, photoError, clearing } = info;
  const age = syncing ? "Syncing…" : time ? catalogAge(time) :
    hydrating ? "Loading…" : !hasKey ? "Connect to sync" : "Not synced";
  const label = count.toLocaleString("en-US") + (count === 1 ? " item" : " items");
  const warning = !!error || (!syncing && time > 0 && Date.now() - time >= CATALOG_TTL);
  if (compact) return <small className={"sku-catalog-brief" + (warning ? " sku-warn" : "")}>
    {count ? label + " · " : "Catalog · "}{age}
  </small>;
  return <section className="sku-stack sku-catalog" aria-label="Catalog and photos">
    <div className={"sku-catalog-pill" + (warning ? " sku-warn" : "")} role="status">
      Catalog: {label} · {age}
    </div>
    {error && <small className="sku-warn" role="alert">{error}</small>}
    {!online && <small>{time ? "Offline. Showing the last saved catalog." : "Connect to download inventory."}</small>}
    <button type="button" className="sku-catalog-sync" disabled={!hasKey || !online || syncing || !isEndpoint}
      onClick={() => void service.refresh(true)}><Icon name="sync" size={18} />Sync Catalog</button>
    <p className="sku-cache-stats" role="status">
      Cached photos: {photoCount.toLocaleString("en-US")} / {count.toLocaleString("en-US")}{" "}
      {photoCount === 1 ? "image" : "images"} ({(photoBytes / 1000000).toFixed(1)} MB)
    </p>
    {photoError && <small className="sku-warn" role="alert">{photoError}</small>}
    <button type="button" className="sku-clear-photos" disabled={clearing}
      onClick={() => void service.photos.clear()}>{clearing ? "Clearing…" : "Clear Photo Cache"}</button>
  </section>;
}



function PartPhoto({ match, thumbnail = false }) {
  let src = "";
  try {
    const url = new URL(photoUrl(match));
    if (url.protocol === "https:" && !url.username && !url.password) src = url.href;
  } catch { /* Unsupported links use the fallback. */ }
  if (!thumbnail && !match.hasPhoto && !src) return null;
  return <PartImage key={destinationKey(match) + ":" + match.sku + ":" + src}
    match={match} src={src} thumbnail={thumbnail} />;
}

function PartImage({ match, src, thumbnail }) {
  const { photos } = useContext(CatalogContext);
  const id = photoKey(match);
  const sku = match.sku ?? "";
  const sheetId = Number(match.sheetId), row = Number(match.row);
  const [shown, display] = useState(id ? null : src);
  const [large, expand] = useState(false);

  useEffect(() => {
    if (!id) return;
    let current = true, objectUrl;
    const item = { sku, sheetId, row, imageUrl: src };
    const show = blob => {
      if (!current) return;
      if (blob) {
        objectUrl = URL.createObjectURL(blob);
        display(objectUrl);
      } else {
        display(navigator.onLine === false ? "" : src);
      }
    };

    const idMatch = src.match(/[?&]id=([A-Za-z0-9_-]+)/);
    const fastSrc = idMatch
      ? ["https:/", "lh" + "3." + "googleusercontent.com", "d", `${idMatch[1]}=w600`].join("/")
      : src;

    photos.read(item).then(blob => {
      if (!current) return;
      if (blob) {
        show(blob);
        return;
      }
      // Show direct CDN image immediately on first view, and cache Blob silently in background
      display(navigator.onLine === false ? "" : fastSrc);
      if (navigator.onLine !== false) {
        void photos.ensure([item], { alreadyChecked: true });
      }
    }).catch(() => {
      if (current) display(navigator.onLine === false ? "" : fastSrc);
    });


    return () => {
      current = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, photos, row, sheetId, sku, src]);

  if (!shown) {
    const pending = shown === null;
    return thumbnail ? (
      <span className={"sku-placeholder" + (pending ? " is-loading" : "")} aria-hidden="true">
        <Icon name="image" size={36} />
      </span>
    ) : (
      <span className="sku-no-photo">{pending ? "Loading photo…" : "Photo unavailable"}</span>
    );
  }

  function failed() {
    if (shown.startsWith("blob:")) {
      void photos.forget(id);
      display(navigator.onLine === false ? "" : src);
    } else if (shown !== src && src) {
      display(src);
    } else {
      display("");
    }
  }


  const photo = (
    <img
      className="sku-photo"
      src={shown}
      alt={thumbnail ? "" : "Part " + (sku || "")}
      loading="eager"
      referrerPolicy="no-referrer"
      decoding="async"
      onError={failed}
    />
  );

  if (thumbnail) return photo;
  return (
    <button
      type="button"
      className="sku-zoom"
      aria-expanded={large}
      aria-label={large ? "Shrink photo" : "Enlarge photo"}
      onClick={() => expand(!large)}
    >
      {photo}
      <span><Icon name={large ? "close" : "search"} size={15} /></span>
    </button>
  );
}





function titleColumn({ headers, values }) {
  const names = headers.map(h => h.trim().replace(/\s+/g, " ").toLowerCase());
  for (const name of ["product name", "part name", "product title", "title", "name", "product", "part", "description"]) {
    const i = names.findIndex((label, j) => label === name && values[j].trim());
    if (i >= 0) return i;
  }
  return -1;
}

function ResultsGrid({ data, matches, select, lastIndex, close }) {
  const focusRef = useRef(null);
  const term = data.action === "search" ? data.query : data.sku;
  return <Panel title={matches.length + " results for “" + term + "”"} close={close} focusRef={focusRef}>
    {data.truncated && <p className="sku-hint">Showing the first {matches.length}. Narrow your search for more.</p>}
    <div className="sku-grid">
      {matches.map((match, i) => (
        <button type="button" key={i} className="sku-result-card" onClick={() => select(i)}
          ref={lastIndex === i ? focusRef : null}>
          <span className="sku-thumb"><PartPhoto match={match} thumbnail /></span>
          <span className="sku-result-title">{match.values[titleColumn(match)] || match.sku || data.sku || "Untitled part"}</span>
          <span className="sku-model">{match.sheetName}</span>
        </button>
      ))}
    </div>
  </Panel>;
}

// Keep one result set across both screens. Remount each detail to discard its draft.
function LookupResults({ data, close, stock, online, restock, unsure }) {
  const [matches, setMatches] = useState(data.matches);
  const [selectedIndex, select] = useState(matches.length === 1 ? 0 : null);
  const [lastIndex, remember] = useState(null);

  function updateQuantity(quantity) {
    setMatches(old => old.map((match, i) => i !== selectedIndex ? match : {
      ...match, quantity,
      values: match.values.map((v, j) => j === match.qtyIndex ? String(quantity ?? "—") : v),
      stockIssue: quantity === null ? "Look up this part again before adjusting." : "",
    }));
  }
  if (selectedIndex === null) {
    return <ResultsGrid data={data} matches={matches} select={select} lastIndex={lastIndex} close={close} />;
  }
  return <Inventory key={selectedIndex} restock={restock} unsure={unsure} item={matches[selectedIndex]} index={selectedIndex}
    count={matches.length} data={data} close={close} stock={stock} online={online}
    updateQuantity={updateQuantity} page={next => {
      if (stock.saving) return;
      if (next === null) remember(selectedIndex);
      select(next);
    }} />;
}

function Inventory({ item, index, count, data, close, stock, online, updateQuantity, page, restock, unsure }) {
  const [reason, selectReason] = useState(restock ? "Restock" : null);
  const [pendingDelta, setPendingDelta] = useState(null);
  const [custom, setCustom] = useState("");
  const [status, setStatus] = useState(null);
  const { sheetName, sheetId, row, url, headers, values, quantity, qtyIndex, binSnapshot } = item;
  const sku = item.sku || data.sku || "";
  const link = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[-\w]+\/[^\\\s]*$/.test(url);
  const titleIndex = titleColumn(item);
  const hasQty = isNonnegativeInt(quantity);
  const unavailable = item.stockIssue || (!hasQty || !DIGITS.test(sku) ||
    !isNonnegativeInt(sheetId) || typeof binSnapshot !== "string" ? "Stock adjustment unavailable." : "");
  const previous = stock.pending;
  const same = previous && previous.sheetName === sheetName && previous.row === row &&
    previous.sku === sku && previous.sheetId === sheetId && previous.binSnapshot === binSnapshot;
  const blocked = !!unavailable || !online || stock.saving || !!previous;
  const canApply = delta => validDelta(delta, reason) && hasQty && isNonnegativeInt(quantity + delta) &&
    (reason !== "Repair" || delta === -1);
  const preview = canApply(pendingDelta);
  let customError = "";
  if (custom && !preview) {
    if (!/^[1-9]\d*$/.test(custom) || Number(custom) > MAX_DELTA) {
      customError = "Enter a whole number from 1 to " + MAX_DELTA + ".";
    } else {
      customError = reason === "Restock" ? "The resulting stock is too large." :
        "Only " + quantity + (quantity === 1 ? " unit available." : " units available.");
    }
  }

  function stockNote() {
    if (stock.saving) return "Saving stock…";
    if (status) return status.text;
    if (unavailable) return unavailable;
    if (!online) return "Connect to change stock.";
    if (previous) return "Resolve the last stock change first.";
    if (customError) return customError;
    if (preview) return reason + " · " + signed(pendingDelta) + (Math.abs(pendingDelta) === 1 ? " unit" : " units");
    if (quantity === 0 && reason !== "Restock") return "Out of stock. Choose Restock to add units.";
    return reason ? "Choose a quantity." : "Select a reason to change stock.";
  }

  function chooseReason(next) {
    selectReason(next);
    setPendingDelta(null);
    setCustom("");
    setStatus(null);
  }
  function enterCustom(value) {
    setCustom(value);
    const delta = /^[1-9]\d{0,2}$/.test(value) ? Number(value) * (reason === "Restock" ? 1 : -1) : null;
    setPendingDelta(canApply(delta) ? delta : null);
  }
  async function confirmChange(retry = false) {
    if (stock.saving || !online || (retry ? !same : blocked || !preview)) return;
    try {
      const event = retry ? previous : {
        action: "adjust", sku, sheetName, sheetId, row, binSnapshot, delta: pendingDelta, reason,
        eventId: makeId(), capturedAt: new Date().toISOString(),
      };
      const receipt = await stock.send(event);
      if (!receipt) return;
      chooseReason(null);
      updateQuantity(receipt.quantity);
      setStatus({ text: (receipt.replayed ? "Already recorded" : "Saved") +
        " · " + receipt.reason + " · " + receipt.before + " → " + receipt.after +
        (receipt.quantity === null ? ". Look up this part again." : "") });
    } catch (error) {
      chooseReason(null);
      if (error.code === "NEGATIVE") updateQuantity(error.quantity ?? null);
      if (error.code === "CHANGED" || error.code === "STOCK") updateQuantity(null);
      setStatus({ text: error.message || "Could not confirm stock.", error: true });
    }
  }

  const allResults = count > 1 && <button type="button" className="sku-all-results"
    disabled={stock.saving} onClick={() => page(null)}>All results ({count})</button>;
  return <Panel title="Inventory" headerAction={allResults} close={close} locked={stock.saving}>
    <div className="sku-part">
      <PartPhoto match={item} />
      <div className="sku-identity">
        <strong>{sku || "No SKU"}</strong>
        {unsure && <small className="sku-warn">Check this SKU against the label before confirming.</small>}
        {titleIndex >= 0 && <b>{values[titleIndex]}</b>}
        <span>{sheetName} · Row {row}</span>
      </div>
    </div>
    {count > 1 && <div className="sku-pages">
      <button type="button" disabled={!index || stock.saving} onClick={() => page(index - 1)}>Previous</button>
      <span>{index + 1} / {count}{data.truncated ? "+" : ""}</span>
      <button type="button" disabled={index + 1 === count || stock.saving} onClick={() => page(index + 1)}>Next</button>
    </div>}
    {data.truncated && <p className="sku-hint">First {count} results. Narrow your search to see more.</p>}
    <section className="sku-stock" aria-label="Stock adjustment" aria-busy={stock.saving}>
      <div className="sku-balance" aria-live="polite" aria-atomic="true">
        In stock: <strong>{hasQty ? quantity : "—"}</strong>
        {preview && <span className="sku-good">→ {quantity + pendingDelta}</span>}
      </div>
      <div className="sku-reasons" role="group" aria-label="Reason">
        {REASONS.map(r => <button key={r} type="button" aria-pressed={reason === r}
          disabled={blocked} onClick={() => chooseReason(r)}>{r}</button>)}
      </div>
      {reason && <>
        <div className="sku-presets" role="group" aria-label="Change quantity">
          {PRESETS[reason].map(delta => <button type="button" key={delta}
            disabled={blocked || !canApply(delta)} aria-pressed={!custom && pendingDelta === delta}
            onClick={() => { setCustom(""); setPendingDelta(delta); }}>{signed(delta)}</button>)}
        </div>
        {reason !== "Repair" && <label className={"sku-custom" + (custom && preview ? " is-selected" : "")}>
          Custom {reason === "Restock" ? "+" : "−"}
          <input type="text" inputMode="numeric" pattern="[0-9]*" autoComplete="off" enterKeyHint="done"
            placeholder="1–500" disabled={blocked} value={custom} aria-invalid={!!customError}
            aria-describedby="sku-stock-note" onChange={e => enterCustom(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
        </label>}
      </>}
      <div id="sku-stock-note" role="status" className={"sku-stock-note " +
        (customError || status?.error ? "sku-bad" : status ? "sku-good" : "sku-hint")}>
        {stockNote()}
      </div>
      {reason && <button type="button" className="sku-primary sku-confirm" disabled={blocked || !preview}
        onClick={() => confirmChange()}>Confirm Change</button>}
      {!stock.saving && same && <button type="button" className="sku-retry" disabled={!online}
        onClick={() => confirmChange(true)}>Retry same {signed(previous.delta)} · {previous.reason}</button>}
    </section>
    <dl className="sku-fields">
      {headers.map((name, i) => ((i === qtyIndex && hasQty) || i === titleIndex) ? null :
        <div key={i}><dt>{name}</dt><dd>{values[i] || "—"}</dd></div>)}
    </dl>
    <div className="sku-card-actions">
      {link && !stock.saving && <a href={url} target="_blank" rel="noopener noreferrer">Open in Google Sheets <Icon name="external" size={17} /></a>}
      <button type="button" className="sku-primary" disabled={stock.saving} onClick={close}><Icon name="scan" />Scan next</button>
    </div>
  </Panel>;
}

function newLine({ sku, amount = "", unsure = false, capturedAt = new Date().toISOString() }) {
  return { sku, amount, unsure, eventId: makeId(), capturedAt };
}

function verifyInventory(data) {
  if (data.found !== true || !Array.isArray(data.matches) || !data.matches.length || !data.matches.every(m =>
    m && typeof m.sheetName === "string" && Number.isInteger(m.row) && typeof m.url === "string" &&
    (data.action !== "find" || !m.sku || m.sku === data.sku) &&
    Array.isArray(m.headers) && Array.isArray(m.values) && m.headers.length === m.values.length &&
    m.headers.every(h => typeof h === "string") && m.values.every(v => typeof v === "string")
  )) throw problem("Unexpected inventory response. Check deployment.", "PROTOCOL");
  return data;
}

// Preserve repeated slip lines. The server also accumulates by (sheet ID, row)
// in submission order, so two receipts for one bin show a running balance.
function reviewLines(lines, catalog) {
  const totals = new Map();
  return lines.map(line => {
    const { sku, amount, eventId, capturedAt } = line;
    const choices = catalog.get(sku);
    const unknown = choices?.length === 0;
    const match = choices?.length === 1 ? choices[0] :
      choices?.find(m => destinationKey(m) === line.target);
    const delta = stockAmount(amount);
    const base = { sku, eventId, capturedAt, delta };
    const key = match && destinationKey(match);
    const repeated = !!match && totals.has(key);
    const before = repeated ? totals.get(key) : match?.quantity;
    const after = isNonnegativeInt(before) && delta ? before + delta : null;
    let issue = "", item = null;
    if (unknown && line.logOnly && delta) item = { ...base, logOnly: true };
    if (match) {
      if (match.stockIssue || !isNonnegativeInt(before)) issue = match.stockIssue || "Check stock in Sheets.";
      else if (delta && !isNonnegativeInt(after)) issue = "The resulting quantity is too large.";
      else if (delta) {
        const { sheetName, sheetId, row, binSnapshot } = match;
        item = { ...base, sheetName, sheetId, row, binSnapshot };
        totals.set(key, after);
      }
    }
    return { line, choices, match, unknown, delta, before, after, item, repeated, issue };
  });
}

function ReceivingLine({ review, index, update, remove, disabled }) {
  const { line, choices, match, unknown, delta, before, after, item, repeated, issue } = review;
  const { sku, amount, unsure } = line;
  const label = "SKU " + sku + ", line " + (index + 1);
  const invalid = !!amount && !delta;
  return <article className="sku-batch-line sku-stack" aria-label={label}>
    <div className="sku-batch-part">
      <span className="sku-thumb">
        <PartPhoto key={match ? destinationKey(match) : "empty"} match={match || {}} thumbnail />
      </span>
      <div className="sku-batch-identity">
        <strong>{match?.title || (unknown ? "Unknown SKU" : choices ? "Select a destination" : "Awaiting lookup")}</strong>
        <span>SKU {sku}</span>
        {match && <span className="sku-model">{match.sheetName}</span>}
        {match && <small>{match.bin ? (/^bin\b/i.test(match.bin) ? "" : "Bin ") + match.bin + " · " : ""}Row {match.row}</small>}
      </div>
      <button type="button" className="sku-icon sku-remove" disabled={disabled}
        aria-label={"Remove " + label} onClick={remove}><Icon name="close" /></button>
    </div>
    {unsure && <small className="sku-warn">Check the printed SKU and quantity. OCR confidence was low.</small>}
    {choices?.length > 1 && <label className="sku-destination">
      Destination for {sku}
      <select aria-label={"Destination for " + label} value={line.target || ""} disabled={disabled}
        onChange={e => update({ target: e.target.value })}>
        <option value="">Choose model and bin</option>
        {choices.map(m => <option key={destinationKey(m)} value={destinationKey(m)}>
          {m.sheetName} · {m.bin ? m.bin + " · " : ""}Row {m.row} · {m.title}
        </option>)}
      </select>
    </label>}
    {unknown && <div className="sku-unmatched">
      <strong className="sku-warn">Not found in inventory</strong>
      <p>Skip this line or record the delivery in ScanLog without changing stock.</p>
      <div className="sku-batch-options">
        <button type="button" disabled={disabled} aria-pressed={!!line.logOnly}
          onClick={() => update({ logOnly: !line.logOnly })}>Log only</button>
        <button type="button" disabled={disabled} onClick={remove}>Skip</button>
      </div>
    </div>}
    <div className="sku-batch-change">
      <div className="sku-batch-preview" aria-live="polite">
        {match && isNonnegativeInt(before) ? <>
          <small>{repeated ? "After prior lines" : "In stock"}</small>
          <strong>{before}{item && <span className="sku-good" aria-label={" to " + after}>
            {" "}<Icon name="arrow" size={16} /> {after}
          </span>}</strong>
        </> : <small>{unknown ? "No stock change" : "Stock unavailable"}</small>}
      </div>
      <label className="sku-batch-qty">Qty +
        <input type="text" inputMode="numeric" pattern="[0-9]*" placeholder="1–500"
          aria-label={"Quantity for " + label} aria-invalid={invalid} autoComplete="off"
          enterKeyHint="done" disabled={disabled} value={amount}
          onChange={e => update({ amount: e.target.value })}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
      </label>
    </div>
    {(issue || invalid) && <small role="alert" className="sku-bad">
      {issue || "Enter a whole number from 1 to 500."}
    </small>}
  </article>;
}

function AccessForm({ hasKey, save, label }) {
  const [draft, edit] = useState("");
  return <form className="sku-stack" onSubmit={e => { e.preventDefault(); if (draft.trim()) save(draft.trim()); }}>
    <label htmlFor="sku-access">{hasKey ? "Replace access key" : "Scanner access key"}</label>
    <input id="sku-access" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
      placeholder="Paste SCANNER_KEY" value={draft} onChange={e => edit(e.target.value)} />
    <small>Use the key from Apps Script · Project Settings. It stays in this tab for the session.</small>
    <button type="submit" className="sku-primary" disabled={!draft.trim()}>{label}</button>
  </form>;
}

function BatchRestock({ source, accessKey, setAccess, online, openCard, beep, close, saved }) {
  const cache = useContext(CatalogContext);
  const local = useSyncExternalStore(cache.subscribe, cache.usable);
  const canLookup = online || local;
  const [lines, setLines] = useState(source.lines);
  const [catalog, setCatalog] = useState(() => new Map());
  const [single, setSingle] = useState(!!source.single);
  const [adding, setAdding] = useState(false);
  const [attempt, retry] = useState(0);
  const [failure, fail] = useState(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const gate = useRef(false);
  const focus = useRef(null);
  const [returning, setReturning] = useState(false);
  // Only new SKU strings trigger a lookup. Typing quantities never makes a request.
  const missing = [...new Set(lines.map(x => x.sku).filter(s => !catalog.has(s)))].join(",");
  useEffect(() => {
    fail(null);
    if (!missing || !accessKey || !canLookup || saving) return;
    const job = new AbortController();
    let active = true;
    async function load() {
      const skus = missing.split(",");
      if (single) {
        const data = await cache.lookup({ action: "find", sku: skus[0] }, accessKey, job);
        if (!active) return;
        if (data.found !== false) {
          openCard(verifyInventory(data), source.lines[0].unsure);
          beep("saved");
          return;
        }
        // Resolve all destinations in the full catalog or live batch lookup before offering log-only.
        setSingle(false);
        return;
      }
      const choices = await cache.batch(skus, job);
      if (active) setCatalog(prev => new Map([...prev, ...choices]));
    }
    const timer = setTimeout(() => load().catch(err => {
      if (!active) return;
      fail(err);
      beep("error");
    }), 0);
    return () => { active = false; clearTimeout(timer); job.abort(); };
  }, [missing, accessKey, canLookup, cache, attempt, single, source, openCard, beep, saving]);

  const review = reviewLines(lines, catalog);
  const items = review.map(r => r.item);
  const valid = !!accessKey && validBatch(items);
  const needsKey = !accessKey || failure?.code === "AUTH";
  const loading = !!missing && canLookup && !needsKey && !failure && !saving;
  const unresolved = review.filter(r => !r.item).length;
  function update(id, change) {
    if (gate.current) return;
    setError("");
    setLines(old => change ? old.map(x => x.eventId === id ? { ...x, ...change } : x)
      : old.filter(x => x.eventId !== id));
  }
  function add(sku) {
    if (gate.current || !DIGITS.test(sku) || lines.length >= MAX_LINES) return;
    const line = newLine({ sku });
    setReturning(true);
    setLines(old => [...old, line]);
    setAdding(false);
    setError("");
  }
  async function save(confirm) {
    if (gate.current || !lines.length || (confirm && !valid)) return;
    gate.current = true;
    setSaving(true);
    setError("");
    try {
      const id = await storeSlip(source.draft, lines, confirm ? items : null);
      saved(id, confirm ? items : null);
    } catch (err) {
      setError(err.code === "STALE" || err.code === "BATCH" ? err.message :
        "Not saved. Check browser storage and retry. No changes sent.");
      beep("error");
      gate.current = false;
      setSaving(false);
    }
  }
  if (adding) return <Keypad onAdd={add} close={() => setAdding(false)} />;
  return <Panel title={single ? "Restock " + lines[0].sku : "Batch Restock"}
    close={close} locked={saving} focusRef={returning ? focus : undefined}>
    <div className="sku-batch sku-stack">
      {source.draft?.warning && <p role="alert" className="sku-warn">{source.draft.warning}</p>}
      {missing && <div className="sku-stack" role="status">
        {!canLookup && <p className="sku-warn">Offline. Reconnect for lookup or save this as a batch draft.</p>}
        {loading && <p>Looking up {single ? lines[0].sku : "inventory"}…</p>}
        {failure && <p className="sku-bad">{failure.message}</p>}
        {needsKey ? <AccessForm hasKey={!!accessKey} label="Save & review"
          save={value => { setAccess(value); retry(n => n + 1); }} /> :
          failure && online && <button type="button" onClick={() => retry(n => n + 1)}>Retry lookup</button>}
      </div>}
      {!single && <>
        <p className="sku-hint">{lines.length} / {MAX_LINES} lines · Check each SKU, destination and quantity.</p>
        {review.map((r, i) => <ReceivingLine key={r.line.eventId} review={r} index={i} disabled={saving}
          update={change => update(r.line.eventId, change)} remove={() => update(r.line.eventId, null)} />)}
        <button type="button" className="sku-batch-add" ref={focus}
          disabled={saving || lines.length >= MAX_LINES} onClick={() => setAdding(true)}>
          + Add SKU manually
        </button>
        <div className="sku-batch-summary sku-stack">
          <p role="status" className={valid ? "sku-good" : "sku-hint"}>
            {valid ? summarize(items) : unresolved ? "Check " + unresolved +
              (unresolved === 1 ? " incomplete line." : " incomplete lines.") : "Add a SKU to begin."}
          </p>
          {valid && !online && <small className="sku-warn">Confirmed batches sync when you reconnect.</small>}
          <button type="button" className="sku-primary sku-confirm" disabled={saving || !valid} onClick={() => save(true)}>
            {saving ? "Saving…" : "Confirm Restock All"}
          </button>
        </div>
      </>}
      {error && <p role="alert" className="sku-bad">{error}</p>}
      {lines.length > 0 && (!single || !loading) && <button type="button" disabled={saving} onClick={() => save(false)}>
        Save as batch draft
      </button>}
    </div>
  </Panel>;
}

function Connection({ sync, batches, hasKey, save, close, pendingFind, pendingQuery, warning, review, online }) {
  const [discard, setDiscard] = useState(null);
  const [error, setError] = useState("");
  async function remove(draft) {
    try {
      await storeSlip(draft, null, null);
      setDiscard(null);
      batches.notify();
    } catch { setError("Could not remove this draft. Reopen the queue."); }
  }
  return <Panel title="Connection & queue" close={close}>
    <div className="sku-stack">
      {hasKey && <CatalogStatus hasKey={hasKey} online={online} />}
      <p role="status"><strong>{batches.count ?? "—"} restock batches pending</strong></p>
      {batches.head && <details>
        <summary>Next batch · {summarize(batches.head.items)}</summary>
        {batches.head.items.map(x => <p key={x.eventId}>{x.sku} · +{x.delta} ·
          {x.logOnly ? " Log only" : " " + x.sheetName + " · Row " + x.row}<br />
          <small>{x.eventId}</small></p>)}
      </details>}
      {batches.error && <p className="sku-warn" role="alert">{batches.error}</p>}
      {batches.last && <small>Last confirmed batch · {summarize(batches.last.items)}</small>}
      {batches.drafts.length > 0 && <section className="sku-stack sku-drafts">
        <strong>Drafts · Review before sending</strong>
        {batches.drafts.map(d => <div key={d.id} className="sku-stack">
          {d.warning && <p className="sku-warn">{d.warning}</p>}
          <small>{new Date(d.lines[0].capturedAt).toLocaleString()} · {d.lines.length} lines</small>
          <div className="sku-batch-options">
            <button type="button" onClick={() => review(d)}>Review {d.lines[0].sku}{d.lines.length > 1 && "…"}</button>
            {discard === d.id ? <>
              <button type="button" className="sku-bad" onClick={() => remove(d)}>Delete draft</button>
              <button type="button" onClick={() => setDiscard(null)}>Cancel</button>
            </> : <button type="button" onClick={() => setDiscard(d.id)}>Discard</button>}
          </div>
        </div>)}
        {error && <p role="alert" className="sku-bad">{error}</p>}
      </section>}
      <p><strong>{sync.count ?? "—"} log scans pending</strong>
        {sync.head && <span> · Next SKU {sync.head.sku}</span>}</p>
      {sync.head && <small>Event {sync.head.eventId}</small>}
      {(warning || sync.error) && <p className="sku-warn" role="alert">{warning || sync.error}</p>}
      {sync.last && <p className="sku-hint">Last confirmed scan · {sync.last.sku}</p>}
      {hasKey && <button type="button" disabled={sync.phase === "syncing" && batches.phase === "syncing"}
        onClick={() => { sync.retry(); batches.retry(); }}>Retry sync</button>}
      <p className="sku-hint">Keep this tab open to sync. Pending scans and confirmed batches stay in this browser until verified. Do not clear site data.</p>
      <AccessForm hasKey={hasKey} save={save}
        label={pendingFind ? "Save & find " + pendingFind : pendingQuery ? "Save & search" : "Save key"} />
      {hasKey && <button type="button" onClick={() => save("")}>Forget key</button>}
    </div>
  </Panel>;
}

function getSessionKey() {
  try { return sessionStorage.getItem(SCOPE + ":key") || ""; } catch { return ""; }
}

export default function Scanner() {
  const video = useRef(null), target = useRef(null), canvas = useRef(null);
  const task = useRef(null);
  const [key, setKey] = useState(getSessionKey);
  const [busy, setBusy] = useState("");
  const [panel, show] = useState(null);
  const [message, report] = useState(null);
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  const sound = useFeedback();
  const [query, setQuery] = useState("");
  const cache = useCatalog(key);
  const stock = useStock(key, sound.beep, cache);
  const markConfirmed = useCallback((id, warning) => {
    report(prev => prev?.id !== id ? prev : warning ?
      { text: warning + " Open the queue to review.", error: true } :
      { text: prev.summary + " · Confirmed by Sheets", saved: true });
  }, []);
  const sync = useSync(key, sound.beep, markConfirmed, cache);
  const batches = useSync(key, sound.beep, markConfirmed, cache, RECEIVING);
  const camera = useCamera(video);
  const reader = useReader();

  useEffect(() => {
    function update() { setOnline(navigator.onLine !== false); }
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
      task.current?.abort();
      task.current = null;
    };
  }, []);

  function manual(initial = "", note = "") {
    report(null);
    show({ type: "manual", initial, note });
  }
  function close() {
    if (stock.saving) return;
    if (task.current) {
      if (busy !== "find" && busy !== "search") return;
      task.current.abort();
      task.current = null;
      setBusy("");
    }
    report(null);
    show(null);
  }
  function setAccess(value) {
    try {
      if (value) sessionStorage.setItem(SCOPE + ":key", value);
      else sessionStorage.removeItem(SCOPE + ":key");
    } catch { /* The in-memory key still works for this page. */ }
    setKey(value);
    if (value === key) { sync.retry(); batches.retry(); void cache.refresh(true); }
  }
  function saveKey(value) {
    setAccess(value);
    close();
    if (panel?.pendingFind && value) void scan("find", panel.pendingFind, value);
    if (panel?.pendingQuery && value) void scan("search", panel.pendingQuery, value);
  }
  const openCard = useCallback((data, unsure) => {
    show({ type: "card", data, restock: true, unsure });
  }, []);

  function receive(rows, manualBatch = false) {
    report(null);
    const single = !manualBatch && rows.length === 1 && !rows[0].amount;
    show({ type: "batch", lines: rows.map(newLine), single });
  }
  function saved(id, items) {
    show(null);
    const summary = items && summarize(items);
    report(items ? { id, summary, text: summary + " · Queued on device" } :
      { text: "Draft saved. Open the queue to review." });
    batches.notify();
  }

  async function scan(action, supplied, useKey = key) {
    if (task.current) return;
    const job = new AbortController();
    task.current = job;
    const active = () => task.current === job;
    setBusy(action);
    report(null);
    const search = action === "search", restock = action === "restock";
    const term = search ? supplied.trim() : "";
    let sku = search ? undefined : supplied;
    try {
      if (search && term.length < 2) throw problem("Enter at least two characters.", "QUERY");
      if (!search && sku === undefined) {
        // Use exactly the visible, centered object-fit:cover frame for a box.
        const capturedAt = new Date().toISOString();
        drawTarget(video.current, restock ? video.current : target.current, canvas.current);
        report({ text: restock ? "Reading the whole label…" : "Reading label…" });
        const data = await reader.read(canvas.current, restock);
        if (!active()) return;
        const rows = restock ? parseManifest(data) : null;
        if (!restock) {
          sku = parseSku(data.text);
          if (!sku) throw problem("No clear five-digit SKU. Try again or enter it.", "READ");
        }
        try { navigator.vibrate?.(35); } catch { /* Unsupported or disabled. */ }
        if (restock) { receive(rows.map(x => ({ ...x, capturedAt }))); return; }
        if (!Number.isFinite(data.confidence) || data.confidence < REVIEW_BELOW) {
          manual(sku, "Low confidence. Check or correct the SKU before continuing.");
          return;
        }
      }
      if (!search && !DIGITS.test(sku)) throw problem("Enter exactly five digits.", "SKU");
      if (restock) { receive([{ sku }]); return; }
      if (!useKey) { show({ type: "sync", pendingFind: sku, pendingQuery: term }); return; }
      report({ text: search ? "Searching inventory…" : "Finding " + sku + "…" });
      const result = await cache.lookup(search ? { action, query: term } : { action, sku }, useKey, job);
      if (!active()) return;
      if (result.found === false) throw problem(search ? "No matches. Try fewer words." :
        sku + " was not found in inventory.", "MISSING");
      report(null);
      show({ type: "card", data: verifyInventory(result) });
      sound.beep("saved");
    } catch (error) {
      if (!active()) return;
      if (error.code === "AUTH") show({ type: "sync", pendingFind: sku, pendingQuery: term, warning: error.message });
      const text = typeof error.code === "string" ? error.message :
        search ? "Could not search inventory." : "Capture failed. Retry or use manual entry.";
      report({ text, error: true });
      sound.beep("error");
    } finally {
      if (active()) {
        if (canvas.current) canvas.current.width = 0;
        task.current = null;
        setBusy("");
      }
    }
  }

  const ready = camera.state === "ready" && reader.state === "ready";
  const cameraNotice = {
    starting: "Starting camera…", denied: "Allow camera access or use manual entry.",
    stopped: "Camera paused. Tap to restart.", unavailable: "Camera unavailable. Check HTTPS and permissions.",
  }[camera.state];
  const pendingCount = sync.count === null || batches.count === null ? null : sync.count + batches.count;
  const phases = [sync.phase, batches.phase];
  const paused = phases.includes("paused");
  const drafts = batches.drafts.length;
  const syncTitle = !key ? "Connect" : paused ? "Check sync" : !online ? "Offline"
    : phases.includes("waiting") ? "Retrying" : phases.includes("syncing") ? "Syncing"
    : pendingCount === null ? "Queue" : pendingCount ? "Pending" : drafts ? "Drafts" : "Queue empty";
  const warning = !online || !key || paused || phases.includes("waiting") || drafts > 0;
  return (
    <CatalogContext.Provider value={cache}>
    <main className="sku-app" onClickCapture={sound.unlock}>
      <header className="sku-bar">
        <div className="sku-brand-stack">
          <span className="sku-brand"><Icon name="scan" size={25} />SKU Scanner</span>
          {key && <CatalogStatus compact hasKey online={online} />}
        </div>
        <button type="button" className={"sku-sync" + (warning ? " sku-warn" : "")}
          disabled={!!busy} onClick={() => show({ type: "sync" })} aria-label={syncTitle + ". Connection and queue. " + (pendingCount ?? "Unknown") + " pending, " + drafts + " drafts"}>
          <Icon name="sync" size={17} />{syncTitle}{!!pendingCount && " · " + pendingCount}
        </button>
      </header>

      <form className="sku-search" role="search" onSubmit={e => {
        e.preventDefault();
        if (task.current) return;
        e.currentTarget.querySelector("input").blur();
        void scan("search", query);
      }}>
        <input type="search" aria-label="Search inventory" placeholder="Part, model or bin"
          value={query} onChange={e => setQuery(e.target.value)} disabled={!!busy}
          autoComplete="off" autoCorrect="off" spellCheck={false} enterKeyHint="search" />
        <button type="submit" aria-label="Search" disabled={!!busy || query.trim().length < 2}>
          <Icon name="search" size={20} />Search
        </button>
      </form>

      <section className="sku-camera" aria-label="Camera view">
        <video ref={video} autoPlay playsInline muted aria-hidden="true" />
        <div ref={target} className={"sku-target" + (busy === "restock" ? " is-wide" : busy ? " is-reading" : "")} aria-hidden="true" />
        <canvas hidden ref={canvas} />
        <div className="sku-tools">
          <button type="button" aria-pressed={!sound.muted} aria-label="Sound" onClick={sound.toggle}>
            <Icon name={sound.muted ? "mute" : "volume"} size={20} />{sound.muted ? "Muted" : "Sound"}
          </button>
          {camera.light !== null && <button type="button" aria-label="Torch" aria-pressed={camera.light}
            disabled={camera.changing || !!busy} onClick={() => camera.toggle().catch(e => report({ text: e.message, error: true }))}>
            <Icon name="flash" size={20} />{camera.light ? "Light on" : "Torch"}
          </button>}
        </div>
        {cameraNotice && <div className="sku-notice">
          <span>{cameraNotice}</span>
          {camera.state !== "starting" && <button type="button" onClick={camera.restart}>Retry camera</button>}
        </div>}
      </section>

      <footer className="sku-controls">
        <div className="sku-result" role="status" aria-live="polite" aria-atomic="true">
          <span className={message?.error ? "sku-bad" : message?.saved ? "sku-good" : message?.id ? "sku-warn" : ""}>
            {message?.text || (reader.state === "starting" ? "Preparing OCR…" : reader.state === "error" ?
              "OCR unavailable. Use manual entry." : "Find inside the box · Restock uses the full view")}
          </span>
        </div>
        {paused && <p className="sku-bad">{batches.phase === "paused" ? batches.error : sync.error} Open the queue above.</p>}
        {drafts > 0 && <button type="button" className="sku-warn" disabled={!!busy}
          onClick={() => show({ type: "sync" })}>Review drafts · {drafts}</button>}
        {stock.pending && <button type="button" className="sku-warn" disabled={!!busy}
          onClick={() => show({ type: "recover" })}>Check stock change · {stock.pending.sku}</button>}
        <Actions busy={busy} disabled={!!busy || !ready} run={scan} />
        <div className="sku-secondary">
          <button type="button" disabled={!!busy} onClick={() => manual()}><Icon name="pad" size={19} />Manual entry</button>
          {reader.state === "error" && <button type="button" onClick={reader.retry}>Retry OCR</button>}
        </div>
      </footer>
      {panel?.type === "manual" && <Keypad {...panel}
        startBatch={sku => receive(sku ? [{ sku }] : [], true)} close={close} busy={busy} run={scan} error={message?.error ? message.text : ""} />}
      {panel?.type === "batch" && <BatchRestock source={panel} accessKey={key} setAccess={setAccess}
        online={online} openCard={openCard} beep={sound.beep} saved={saved} close={close} />}
      {panel?.type === "card" && <LookupResults {...panel} stock={stock} online={online} close={close} />}
      {panel?.type === "recover" && <Recovery stock={stock} online={online} close={close} done={receipt => {
        show(null);
        report({ text: receipt.sku + " · Stock change confirmed. " +
          (receipt.quantity === null ? "Look up again." : "In stock: " + receipt.quantity) });
      }} />}
      {panel?.type === "sync" && <Connection sync={sync} batches={batches} online={online}
        review={draft => show({ type: "batch", draft, lines: draft.lines })} hasKey={!!key} save={saveKey} close={close} pendingFind={panel.pendingFind} pendingQuery={panel.pendingQuery} warning={panel.warning} />}
    </main>
    </CatalogContext.Provider>
  );
}
