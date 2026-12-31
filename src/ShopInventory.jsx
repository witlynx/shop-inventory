// Shop Inventory 4.3.0 · React + Vite + Tesseract.js
// Pair with the 4.3 Apps Script. Only confirmed receiving slips auto-sync.
// A pending cart is immutable. Check its IDs before explicit retry or cancellation.
// The server closes cancelled IDs under the same lock as normal stock writes.
// Each catalog row carries its latest server stockSeq, including on disk.
// Forgetting the session key hides operational details but retains pending work.
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createWorker, PSM } from "tesseract.js";
import "./ShopInventory.css";

const ENDPOINT = import.meta.env.VITE_GOOGLE_SCRIPT_URL;
const DEFAULT_CATALOG_NAME = "Shop Inventory";
const catalogTitle = value => (typeof value === "string" && value.trim()) || DEFAULT_CATALOG_NAME;

const SCOPE = "inv-scanner:v1:" + ENDPOINT;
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
const PICK_DB = SCOPE + ":pick-cart:v1";
const SINGLE_DB = SCOPE + ":single:v1";
const PickContext = createContext(null);
const PAGE_SIZE = 30;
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

const MEASUREMENT = /^(?:kg|g|mm|cm|m|lb|lbs|oz|v|w|ah|pcs)\.?$/i;
const quantityLabel = /^(?:qty|quantity)\.?$/i;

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
      const prev = cells[i - 1], left = prev?.text || "";
      if (/^(?:invoice|reference|order|phone|total|date|zip|tracking|qty|quantity)$/i.test(left)) continue;
      const labeled = quantityLabel.test(cells[i + 1]?.text || "");
      const offset = labeled ? 2 : 1;
      const next = cells[i + offset], tail = cells[i + offset + 1];
      const right = next?.text || "";
      if (MEASUREMENT.test(next?.text || "")) continue;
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
      // Only a nearby standalone integer may be inferred without a quantity label.
      const suffix = tail?.text || "";
      const tooFar = !labeled && box && q && q.x0 - box.x1 > 18 * (box.y1 - box.y0);
      const integer = onRight && !tooFar && /^\d{1,4}$/.test(right) &&
        !MEASUREMENT.test(suffix) && !/^[.,/\\]/.test(suffix) &&
        !/^(?:x|×|\d{1,4})$/i.test(suffix);
      const amount = integer ? String(Number(right)) : "";
      const unsure = (labeled && !integer) || (!integer && /^\d/.test(right)) ||
        [word, ...(integer ? [next.word] : [])].some(w =>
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

const validSequence = n => Number.isSafeInteger(n) && n > 0;
const matchingSequence = (data, receipt) => validSequence(data.stockSeq) && receipt.stockSeq === data.stockSeq;

// URLSearchParams enables a simple form POST. Never use no-cors: we need the receipt.
async function request(fields, key, controller) {
  if (!isEndpoint) throw problem("Check the Apps Script /exec URL.", "CONFIG");
  if (!key) throw problem("Enter your access key.", "AUTH");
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
            !sameTarget(data, fields)) {
          throw problem("Unmatched stock rejection.", "PROTOCOL", true);
        }
        if (!validSequence(data.stockSeq)) throw problem("Missing stock sequence.", "PROTOCOL", true);
        error.stockSeq = data.stockSeq;
        error.quantity = isNonnegativeInt(data.quantity) ? data.quantity : null;
      }
      throw Object.assign(error, { rejectedByServer: true, eventId: data.eventId, sku: data.sku });
    }
    const identity = fields.action === "search" ? "query" : "sku";
    const matches = fields.action === "sync_all" ? Array.isArray(data?.rows) :
      fields.action === "photos_batch" ? Array.isArray(data?.photos) :
      fields.action === "batch_lookup" ? JSON.stringify(data?.skus) === fields.skus :
      fields.action === "batch_restock" || fields.action === "batch_adjust" ?
        Array.isArray(data?.receipts) : data?.[identity] === fields[identity];
    if (data?.ok !== true || data.action !== fields.action || !matches) {
      throw problem("Update the Apps Script deployment.", "PROTOCOL");
    }
    if (fields.action !== "photos_batch" && !validSequence(data.stockSeq)) {
      throw problem("Deploy Shop Inventory 4.3 before updating stock.", "PROTOCOL");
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

function validBinSnapshot(text) {
  if (typeof text !== "string") return false;
  try {
    const bins = JSON.parse(text);
    return Array.isArray(bins) && bins.every(v => typeof v === "string") && JSON.stringify(bins) === text;
  } catch { return false; }
}

function validDestination(m) {
  return typeof m.sheetName === "string" && !!m.sheetName.trim() &&
    isNonnegativeInt(m.sheetId) && Number.isSafeInteger(m.row) && m.row > 1 &&
    validBinSnapshot(m.binSnapshot);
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
    choices.get(m.sku).push({ ...m, stockSeq: data.stockSeq });
  }
  const missing = skus.filter(sku => !choices.get(sku).length);
  if (missing.length !== data.notFound.length || !missing.every(s => data.notFound.includes(s))) throw bad();
  return choices;
}

// This database contains disposable read data only. Never store ACCESS_KEY here.
const CACHE_DB = SCOPE + ":catalog:v1";
const CATALOG_TTL = 15 * 60 * 1000;
const PHOTO_LIMIT = 3; // Concurrent HTTP batches per tab.
const PHOTO_BATCH_SIZE = 15;
const PHOTO_BATCH_DELAY = 40;
const PHOTO_RESERVE = 8 * 1024 * 1024;
const DRIVE_IMAGE = /^https:\/\/drive\.google\.com\/thumbnail\?id=[A-Za-z0-9_-]{1,256}&sz=w600(?:&resourcekey=[A-Za-z0-9_-]{1,256})?$/;
const CatalogContext = createContext(null);
const idb = req => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

function cacheDatabase(name = CACHE_DB) {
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
      const req = indexedDB.open(name, 1);
      let blocked = false;
      req.onupgradeneeded = () => {
        const db = req.result;
        if (name === SINGLE_DB) { db.createObjectStore("single"); return; }
        if (name === PICK_DB) {
          db.createObjectStore("cart");
          return;
        }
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
    let timer;
    const done = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        try { tx.abort(); } catch { /* Already finished. */ }
        close();
        reject(new Error("Storage timed out. Retry."));
      }, 15000);
      tx.oncomplete = () => { clearTimeout(timer); resolve(); };
      tx.onabort = () => { clearTimeout(timer); reject(tx.error || new Error("Cache transaction aborted.")); };
    });
    try {
      const stores = Object.fromEntries(names.map(name => [name, tx.objectStore(name)]));
      const [value] = await Promise.all([work(stores), done]);
      return value;
    } catch (error) {
      clearTimeout(timer);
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
  if (!validSequence(data.stockSeq)) throw bad();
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
    if (!validSequence(r?.stockSeq) || !Number.isInteger(r.titleIndex) || r.titleIndex < -1 || r.titleIndex >= r.values?.length) throw bad();
    if (!r || !validDestination(r) || seen.has(destinationKey(r)) ||
        typeof r.sku !== "string" || (r.sku && !DIGITS.test(r.sku)) ||
        typeof r.hasPhoto !== "boolean" || typeof r.imageUrl !== "string" ||
        typeof r.url !== "string" || typeof r.stockIssue !== "string" ||
        !Array.isArray(r.headers) || !Array.isArray(r.values) || r.headers.length !== r.values.length ||
        !r.headers.every(h => typeof h === "string") || !r.values.every(v => typeof v === "string") ||
        !Number.isSafeInteger(r.qtyIndex) || r.qtyIndex < -1 || r.qtyIndex >= r.values.length ||
        !(isNonnegativeInt(r.quantity) || (r.quantity === null && r.stockIssue))) throw bad();
    seen.add(destinationKey(r));
  }
}

function sameTarget(row, event) {
  return !!row && row.sku === event.sku &&
    targetFields.every(field => row[field] === event[field]);
}

function withQuantity(row, quantity, stockSeq) {
  const values = row.values.slice();
  values[row.qtyIndex] = String(quantity);
  return { ...row, values, quantity, stockSeq, stockIssue: "" };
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
      const title = partTitle(r);
      return { sku, sheetId: r.sheetId, row: r.row, sheetName: r.sheetName,
        quantity: r.quantity, stockIssue: r.stockIssue, binSnapshot: r.binSnapshot,
        title: title || sku, bin: parseBins(r), photoUrl: r.imageUrl, hasPhoto: r.hasPhoto };
    })]));
  }

  function patch(changes) {
    for (const change of changes) {
      const i = positions.get(destinationKey(change));
      if (!validSequence(change.stockSeq)) return false;
      if (rows[i] && rows[i].stockSeq >= change.stockSeq) continue;
      if (!sameTarget(rows[i], change) || rows[i].qtyIndex < 0 || !isNonnegativeInt(change.quantity)) return false;
    }
    for (const change of changes) {
      const i = positions.get(destinationKey(change));
      if (change.stockSeq <= rows[i].stockSeq) continue;
      rows[i] = withQuantity(rows[i], change.quantity, change.stockSeq);
      text[i] = terms(rows[i], i);
    }
    return true;
  }
  return { lookup, batch, patch, keys, count: rows.length, rows };
}

const emptyUsage = () => ({ count: 0, bytes: 0, epoch: makeId() });

function decodePhoto(data, item) {
  const cleanB64 = String(data.base64 || "").replace(/\s+/g, "");
  if (
    Number(data.sheetId) !== Number(item.sheetId) ||
    Number(data.row) !== Number(item.row) ||
    String(data.sku ?? "") !== String(item.sku ?? "") ||
    data.imageUrl !== photoUrl(item) ||
    !["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"].includes(data.mimeType) ||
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

// Coalesce matching SKU + URL misses across all visible images.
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
        let changed = false;
        entries.forEach(({ job, blob }, i) => {
          // Live lookup is allowed before the first catalog is available.
          if (keys && !keys.has(job.id)) return;
          photos.put({ key: job.id, owner: owner(), blob, byteSize: blob.size });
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
    const transient = data.photos.flatMap((photo, i) =>
      photo?.index === i && !photo.ok && photo.retryable ? [i] : []);
    if (transient.length && navigator.onLine !== false) {
      await new Promise(resolve => setTimeout(resolve, 800));
      if (!live()) return;
      try {
        const retry = await request({ action: "photos_batch",
          items: JSON.stringify(transient.map(i => pending[i].item)) }, accessKey, controller);
        transient.forEach((i, j) => {
          if (retry.photos[j]?.index === j) data.photos[i] = { ...retry.photos[j], index: i };
        });
      } catch (error) { if (error.code === "AUTH") rejected(error); }
      if (!live()) return;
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
      const run = () => download(jobs, controller);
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

  function ensure(items) {
    return Promise.all(items.map(source => {
      const item = photoItem(source);
      if (!item || !enabled() || clearing) return null;
      const id = photoKey(item);
      if (tasks.has(id)) return tasks.get(id).promise;
      const job = { id, item, generation };
      job.promise = new Promise(resolve => { job.resolve = resolve; });
      tasks.set(id, job);
      if (full || navigator.onLine === false) finish(job);
      else {
        queue.push(job);
        if (timer === null) timer = setTimeout(pump, PHOTO_BATCH_DELAY);
      }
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
  let retryTimer, interval, memoryOnly = false, needsCatalogUpgrade = false;
  const replayJobs = new Set();
  let state = { catalogName: DEFAULT_CATALOG_NAME, count: 0, time: 0, rows: null,
    syncing: false, hydrating: !!accessKey, error: "",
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
    // Keep older snapshots searchable offline. Refresh their missing title
    // and new photo sources as soon as a connection is available.
    needsCatalogUpgrade = typeof meta.catalogName !== "string";
    patch({ catalogName: catalogTitle(meta.catalogName), eligible: index.keys.size,
      count: index.count, time: meta.time, rows: index.rows.slice(), error: "" });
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
        patch({ catalogName: DEFAULT_CATALOG_NAME, count: 0, time: 0, rows: null });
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
      if (memory?.rows.some(row => row.stockSeq > data.stockSeq)) { retrySoon(); return; }
      data.rows = data.rows.map(row => ({ ...row, stockSeq: data.stockSeq }));
      const built = buildIndex(data);
      if (serial !== start) { retrySoon(); return; }
      denied = false;
      const snapshot = { owner, revision: makeId(), catalogName: catalogTitle(data.catalogName),
        count: data.rows.length, time: Date.now(),
        stockSeq: data.stockSeq, syncedAt: data.syncedAt, index: data.index };
      try {
        if (!owner) throw new Error("Storage disabled");
        const usage = await db.run(["meta", "catalog", "photos"], "readwrite", async stores => {
          const { meta, catalog } = stores;
          const previous = await idb(meta.get("snapshot"));
          if (serial !== start || !active || previous?.revision !== before?.revision ||
              (previous?.owner === owner && previous.stockSeq > data.stockSeq)) return null;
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
    if (now >= nextAttempt && (needsCatalogUpgrade || !memory?.count || age >= CATALOG_TTL || age < 0)) {
      void refresh();
    }
  }
  async function resume() {
    if (!active || document.hidden) return;
    if (!loading && !current) await hydrate();
    if (enabled()) { nextAttempt = 0; auto(); }
  }

  // If disk writes fail, never reload an older balance over a confirmed one.
  // An invalid snapshot leaves durable writes untouched.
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
    patch({ catalogName: DEFAULT_CATALOG_NAME, eligible: 0, count: 0, time: 0, rows: null, error: reason });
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
    if (error.code === "AUTH") invalidate("Check the access key.", true);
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
    // The index replaces only changed cards. Publish a stable array snapshot
    // for browsing without making the grid subscribe to photo progress.
    if (memory) patch({ rows: memory.rows.slice() });
    if (!owner) return;
    if (memoryOnly) { markDiskStale(); return; }
    void db.run(["meta", "catalog"], "readwrite", async ({ meta, catalog }) => {
      const info = await idb(meta.get("snapshot"));
      if (!info || info.owner !== owner || info.invalid) return null;
      const stored = await Promise.all(changes.map(x => idb(catalog.get([Number(x.sheetId), Number(x.row)]))));
      // A delayed receipt must not replace a newer balance or invalidate a
      // later, already verified destination in a different browser tab.
      const fresh = (row, i) => !row || row.stockSeq < changes[i].stockSeq;
      const invalid = stored.some((row, i) => fresh(row, i) &&
        (!sameTarget(row, changes[i]) || row.qtyIndex < 0 || !isNonnegativeInt(changes[i].quantity)));
      if (!invalid) stored.forEach((row, i) => {
        const x = changes[i];
        if (fresh(row, i)) catalog.put(withQuantity(row, x.quantity, x.stockSeq));
      });
      const stockSeq = Math.max(info.stockSeq, ...changes.map(x => x.stockSeq));
      meta.put({ ...info, stockSeq, revision: snapshotRevision, invalid }, "snapshot");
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
    catalogName: () => state.catalogName,
    rows: () => state.rows,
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
    if (!r || !matchingSequence(data, r)) return false;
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

// Receiving is the only automatic write queue. Drafts and quarantined
// records are always excluded from delivery.
async function deliver(item, key, controller) {
  if (!validBatch(item.items)) throw problem("Check the stored restock before syncing.", "STORAGE");
  const data = await request({ action: "batch_restock", items: JSON.stringify(item.items) }, key, controller);
  if (!validReceipt(data, item.items)) {
    throw problem("Unmatched restock receipt. Retry with the same IDs.", "PROTOCOL");
  }
  return data.receipts;
}

function queueStore(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(RECEIVING, 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore("pending", { keyPath: "seq", autoIncrement: true });
      store.createIndex("eventId", "eventId", { unique: true });
      open.result.createObjectStore("drafts", { keyPath: "id" });
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      const stores = ["pending", "drafts"];
      let tx;
      try {
        tx = db.transaction(stores, mode);
        const result = run(tx.objectStore("pending"), tx.objectStore("drafts"));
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

function snapshot() {
  return queueStore("readonly", (store, drafts) => {
    const pending = store.getAll(), saved = drafts.getAll();
    return () => {
      const active = pending.result.filter(x => !x.quarantine);
      return { count: active.length, item: active[0], drafts: saved.result,
        quarantine: pending.result.filter(x => x.quarantine) };
    };
  });
}

function reviewQueueItem(item, warning) {
  return queueStore("readwrite", store => {
    const read = store.get(item.seq);
    read.onsuccess = () => {
      const live = read.result;
      if (!live || live.eventId !== item.eventId) return;
      if (warning && !live.quarantine) store.put({ ...live, quarantine: warning });
      if (!warning && live.quarantine) store.delete(item.seq);
    };
    return () => undefined;
  });
}

// A revision check prevents a second tab from confirming an edited or deleted draft.
// Moving a draft into the queue is a single transaction, completed before any POST.
async function storeSlip(draft, lines, items) {
  if (items && !validBatch(items)) throw problem("Check all quantities and destinations.", "BATCH");
  const id = draft?.id || makeId();
  const saved = lines && { id, revision: makeId(), lines: lines.map(
    ({ sku, amount, eventId, capturedAt, unsure, target, targetSnapshot, logOnly }) =>
      ({ sku, amount, eventId, capturedAt, unsure, target, targetSnapshot, logOnly: !!logOnly })) };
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
  });
  if (!written) throw problem("This draft changed in another tab. Reopen the queue.", "STALE");
  return id;
}

function finishItem(item, rejected) {
  return queueStore("readwrite", (store, drafts) => {
    const read = store.get(item.seq);
    read.onsuccess = () => {
      if (read.result?.eventId !== item.eventId) return;
      if (rejected) {
        // Only a verified business rejection may return a slip for editing.
        drafts.add({ id: item.eventId, revision: makeId(), warning: rejected,
          lines: item.items.map(x => ({ sku: x.sku, amount: String(x.delta),
            eventId: x.eventId, capturedAt: x.capturedAt, logOnly: !!x.logOnly,
            ...(!x.logOnly && { target: destinationKey(x), targetSnapshot: pickTarget(x) }) })) });
      }
      store.delete(item.seq);
    };
    return () => undefined;
  });
}

function useReceiving(key, beep, confirmed, cache) {
  const [status, set] = useState({ count: null, drafts: [], quarantine: [], phase: "idle" });
  const wake = useRef(() => {});
  const retry = useCallback(() => wake.current(true), []);
  const notify = useCallback(() => wake.current(false), []);

  useEffect(() => {
    let stopped = false, busy = false, paused = false, rerun = false;
    let timer, retryAt = 0, failures = 0, controller, channel, readVersion = 0;
    const patch = update => { if (!stopped) set(prev => ({ ...prev, ...update })); };
    const inspect = async () => {
      const version = ++readVersion;
      const info = await snapshot();
      if (version === readVersion) patch({ count: info.count, head: info.item, drafts: info.drafts, quarantine: info.quarantine });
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
          if (!key) { patch({ phase: "key", error: "Enter the access key to sync." }); return; }
          if (navigator.onLine === false) {
            patch({ phase: "offline", error: "Saved on device. Waiting for internet." });
            timer = setTimeout(() => kick(true), 30000);
            return;
          }
          patch({ phase: "syncing", error: "" });
          controller = new AbortController();
          try {
            const receipts = await deliver(item, key, controller);
            if (!stopped && receipts) {
              try { cache.received(receipts); } catch { /* A cache failure cannot undo a receipt. */ }
            }
          } catch (error) {
            if (stopped) return;
            cache.rejected(error);
            const permanent = error.code === "STORAGE" || (error.rejectedByServer &&
              !error.retryable && ["CONFLICT", "EVENT", "SKU", "BATCH", "RESTOCK"].includes(error.code));
            if (permanent) {
              await reviewQueueItem(item, error.message);
              if (stopped) return;
              confirmed(item.eventId, error.message);
              channel?.postMessage({ confirmedId: item.eventId, warning: error.message });
              beep("error");
              continue;
            }
            if (!error.rejectedByServer || error.retryable ||
                !["CHANGED", "STOCK"].includes(error.code) ||
                !item.items.some(x => x.eventId === error.eventId && x.sku === error.sku)) throw error;
            const warning = error.sku + " · " + error.message;
            await finishItem(item, warning);
            if (stopped) return;
            confirmed(item.eventId, warning);
            channel?.postMessage({ confirmedId: item.eventId, warning });
            beep("error");
            continue;
          }
          if (stopped) return;
          await finishItem(item);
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
      channel = new BroadcastChannel(RECEIVING);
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
  }, [key, beep, confirmed, cache]);
  return { ...status, retry, notify };
}

function useFeedback() {
  const context = useRef(null);
  const [muted, setMuted] = useState(() => {
    try { return localStorage.getItem("shop-inventory:muted") === "true"; } catch { return false; }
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
    try { localStorage.setItem("shop-inventory:muted", String(silent.current)); } catch { /* Optional. */ }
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

function useReader(isActive) {
  const slot = useRef(null);
  const recognition = useRef(0);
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
    // Leave Tesseract cold on the home screen. Reuse the worker after the first scan.
    if (!isActive) return;
    const timer = setTimeout(() => start().catch(() => {}), 0);
    return () => clearTimeout(timer);
  }, [isActive, start]);
  useEffect(() => reset, [reset]);

  const invalidateRead = useCallback(() => { recognition.current++; }, []);
  useLayoutEffect(() => invalidateRead, [isActive, invalidateRead]);

  async function read(canvas, restock = false) {
    const jobId = ++recognition.current;
    const ready = start();
    const entry = slot.current;
    try {
      const worker = await ready;
      if (jobId !== recognition.current || slot.current !== entry) throw new Error("Reader changed");
      // Per-job overrides are restored by Tesseract after recognition. Request
      // geometry only for slips. Empty whitelist keeps dots, slashes and letters.
      const job = restock ? worker.recognize(canvas, {
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK, tessedit_char_whitelist: "",
      }, { blocks: true, text: true }) : worker.recognize(canvas, {
        tessedit_pageseg_mode: PSM.SINGLE_LINE, tessedit_char_whitelist: "0123456789#",
      });
      const { data } = await deadline(job, restock ? 30000 : 15000);
      if (jobId !== recognition.current) throw new Error("Scan cancelled");
      return data;
    } catch {
      if (jobId === recognition.current && slot.current === entry) { reset(); setState("error"); }
      throw problem("Reader unavailable. Retry OCR or use manual entry.", "OCR");
    }
  }
  return { state, read, retry: () => start().catch(() => {}) };
}

function useCamera(videoRef, isActive) {
  const [cycle, setCycle] = useState(0);
  const [state, setState] = useState("starting");
  const [light, setLight] = useState(null);
  const [changing, setChanging] = useState(false);
  const track = useRef(null);
  const restart = () => setCycle(n => n + 1);

  // Release the hardware in the same commit that removes the viewfinder.
  // A late permission grant from an earlier activation is stopped in start().
  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!isActive || !video) return;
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
        if (!active || id !== generation || document.hidden) { next.getTracks().forEach(t => t.stop()); return; }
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
  }, [cycle, videoRef, isActive]);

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
  return { state: isActive ? state : "inactive", restart, toggle, changing, light: isActive ? light : null };
}

function Icon({ name, size = 22 }) {
  const paths = {
    catalog: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    cart: "M2 3h3l3 13h11l3-10H6M10 20a1 1 0 1 1-2 0 1 1 0 0 1 2 0Zm10 0a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z",
    folder: "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
    bin: "M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4m-9 4v10M7.5 5l9 4",
    minus: "M5 12h14",
    left: "M20 12H4m7-7-7 7 7 7",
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
function Panel({ title, close, children, onKeyDown, locked = false, headerAction, focusRef, className = "" }) {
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
    <dialog ref={ref} className={className ? "inv-panel " + className : "inv-panel"}
      aria-labelledby="inv-panel-title" onKeyDown={onKeyDown}
      onCancel={e => { e.preventDefault(); if (!locked) close(); }}>
      <div className="inv-panel-head">
        <h2 id="inv-panel-title">{title}</h2>
        {headerAction}
        <button type="button" className="inv-icon" disabled={locked} onClick={close} aria-label="Close"><Icon name="close" /></button>
      </div>
      {children}
    </dialog>
  );
}

function Actions({ busy, disabled, run }) {
  return <div className="inv-actions">
    <button type="button" className="inv-primary" disabled={disabled} onClick={() => run("find")}>
      <Icon name="search" />{busy === "find" ? "Finding…" : "Find SKU"}
    </button>
    <button type="button" className="inv-primary inv-restock" disabled={disabled} onClick={() => run("restock")}>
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
    <div className="inv-pad">
      <p className="inv-hint" role="status">{error || note || "Enter all five digits, including leading zeros."}</p>
      <output aria-label="SKU" aria-live="polite">{value.padEnd(5, "–")}</output>
      <div className="inv-keys">
        {"123456789".split("").map(d => <button type="button" key={d} disabled={!!busy} onClick={() => digit(d)}>{d}</button>)}
        <button type="button" className="inv-clear" disabled={!!busy} onClick={() => setValue("")}>Clear</button>
        <button type="button" disabled={!!busy} onClick={() => digit("0")}>0</button>
        <button type="button" disabled={!!busy} aria-label="Delete digit" onClick={back}><Icon name="back" /></button>
      </div>
      {onAdd ? <button type="button" className="inv-primary" disabled={!DIGITS.test(value)}
        onClick={() => onAdd(value)}>Add to review</button> :
        <Actions busy={busy} disabled={!!busy || !DIGITS.test(value)} run={action => run(action, value)} />}
      {startBatch && <button type="button" disabled={!!busy || (!!value && !DIGITS.test(value))}
        onClick={() => startBatch(value)}>Start a manual batch</button>}
    </div>
  </Panel>;
}

const PRESETS = { Repair: [-1], Shipped: [-1, -2, -3], Restock: [1, 5, 10] };
const REASONS = Object.keys(PRESETS);
const SELECT_REASON = "Select a reason";
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const isNonnegativeInt = n => Number.isSafeInteger(n) && n >= 0;
const signed = n => (n > 0 ? "+" : "−") + Math.abs(n);

function validDelta(delta, reason) {
  return Number.isSafeInteger(delta) && delta !== 0 && Math.abs(delta) <= MAX_DELTA &&
    REASONS.includes(reason) && (reason === "Restock" ? delta > 0 : delta < 0);
}

function ReasonOptions({ value, onChange, disabled, className }) {
  return <div className={className} role="group" aria-label="Reason">
    {REASONS.map(reason => <button key={reason} type="button" aria-pressed={value === reason}
      disabled={disabled} onClick={() => onChange(reason)}>{reason}</button>)}
  </div>;
}

function validTicket(t) {
  return t?.action === "adjust" && typeof t.sku === "string" && DIGITS.test(t.sku) &&
    validDelta(t.delta, t.reason) && validDestination(t) && typeof t.eventId === "string" && UUID4.test(t.eventId) &&
    typeof t.capturedAt === "string" && Number.isFinite(Date.parse(t.capturedAt)) &&
    new Date(t.capturedAt).toISOString() === t.capturedAt;
}

// One durable, endpoint-scoped ticket, claimed before any online adjustment.
// Never replace an unknown or corrupted record just because it cannot be read.
const damagedTicket = "Saved stock ticket is unreadable. Verify ScanLog and browser storage before adjusting.";
function useStock(accessKey, beep, cache) {
  const db = useMemo(() => cacheDatabase(SINGLE_DB), []);
  const [pending, setPending] = useState(null);
  const [warning, setWarning] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const gate = useRef(null), channel = useRef(null), revision = useRef(0);
  const lastTap = useRef(-Infinity);

  const nextRevision = useCallback(() => ++revision.current, []);
  const reload = useCallback(async () => {
    const version = nextRevision();
    if (!accessKey) {
      setPending(null);
      setWarning("");
      setLoading(false);
      return;
    }
    try {
      const ticket = await db.run(["single"], "readonly", ({ single }) => idb(single.get("pending")));
      if (version !== revision.current) return;
      if (ticket !== undefined && !validTicket(ticket)) throw problem(damagedTicket, "STORAGE");
      setWarning("");
      setPending(ticket || null);
    } catch {
      if (version === revision.current) { setWarning(damagedTicket); setPending(null); }
    } finally { if (version === revision.current) setLoading(false); }
  }, [db, accessKey, nextRevision]);

  useEffect(() => {
    let bus;
    try {
      bus = new BroadcastChannel(SINGLE_DB);
      bus.onmessage = reload;
      channel.current = bus;
    } catch { /* The transaction checks ownership even without BroadcastChannel. */ }
    void reload();
    window.addEventListener("pageshow", reload);
    document.addEventListener("visibilitychange", reload);
    return () => {
      nextRevision();
      gate.current?.abort();
      gate.current = null;
      bus?.close();
      channel.current = null;
      window.removeEventListener("pageshow", reload);
      document.removeEventListener("visibilitychange", reload);
      db.close();
    };
  }, [db, reload, nextRevision]);

  function notify() {
    try { channel.current?.postMessage("changed"); } catch { /* Optional. */ }
  }

  async function send(event) {
    if (warning || loading) throw problem(warning || "Checking previous stock changes.", "STORAGE");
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
      throw problem(!accessKey ? "Connect with your access key." :
        !isEndpoint ? "Check the /exec URL." : "Stock changes need internet.", "OFFLINE");
    }
    const controller = new AbortController();
    lastTap.current = performance.now();
    gate.current = controller;
    setSaving(true);
    async function clear() {
      await db.run(["single"], "readwrite", async ({ single }) => {
        const stored = await idb(single.get("pending"));
        if (JSON.stringify(stored) === JSON.stringify(event)) await idb(single.delete("pending"));
      });
      notify();
      await reload();
    }
    try {
      try {
        revision.current++;
        await db.run(["single"], "readwrite", async ({ single }) => {
          const stored = await idb(single.get("pending"));
          if (pending) {
            if (JSON.stringify(stored) !== JSON.stringify(event)) throw problem("Ticket changed. Recheck stock.", "PENDING");
          } else {
            if (stored !== undefined) throw problem("Another adjustment is pending.", "PENDING");
            await idb(single.add(event, "pending"));
          }
        });
      } catch (error) {
        await reload();
        throw error.code === "PENDING" ? error : problem("Cannot save recovery ticket. No change sent.", "STORAGE");
      }
      if (gate.current !== controller) return null;
      notify();
      setPending(event);
      const data = await request(event, accessKey, controller);
      if (gate.current !== controller) return null;
      if (data.adjusted !== true || data.eventId !== event.eventId || data.capturedAt !== event.capturedAt ||
          !sameTarget(data, event) ||
          data.delta !== event.delta || data.reason !== event.reason ||
          !validDelta(data.delta, data.reason) || !isNonnegativeInt(data.before) || !isNonnegativeInt(data.after) ||
          data.before + event.delta !== data.after || typeof data.replayed !== "boolean" ||
          (data.replayed === true ? data.quantity !== null && !isNonnegativeInt(data.quantity) : data.quantity !== data.after)) {
        throw problem("Unmatched stock receipt.", "PROTOCOL", true);
      }
      try { await clear(); } catch { await reload(); }
      try { cache.confirmed([data]); }
      catch { /* The verified receipt is independent of browser storage. */ }
      beep("saved");
      return data;
    } catch (error) {
      if (gate.current !== controller) return null;
      if (error.code === "NEGATIVE") cache.confirmed([{ ...event, stockSeq: error.stockSeq, quantity: error.quantity }]);
      else cache.rejected(error);
      // A transport failure is ambiguous. Never manufacture a replacement event ID.
      // An explicit business rejection (after the ID check) cannot have committed.
      if (error.rejectedByServer && !error.retryable &&
          (!pending || ["CHANGED", "STOCK", "NEGATIVE", "CONFLICT"].includes(error.code))) {
        try { await clear(); } catch { await reload(); }
      }
      beep("error");
      throw error;
    } finally {
      if (gate.current === controller) {
        gate.current = null;
        setSaving(false);
      }
    }
  }
  return { send, saving, pending: accessKey ? pending : null, loading, warning: accessKey ? warning : "", reload };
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
    <div className="inv-stack">
      {event && <>
        <strong>{event.sku} · {signed(event.delta)}</strong>
        <span>{event.sheetName}{binLabel(event) && " · " + binLabel(event)}</span>
        <div className="inv-reason-head"><strong>Reason</strong> <span>{event.reason}</span></div>
        <small>Event {event.eventId}</small>
        <p>Confirmation is missing. Retrying uses the same ID and applies this change if it was never saved.</p>
        {!online && <p className="inv-warn">Connect to check this change.</p>}
        <button type="button" className="inv-primary" onClick={retry} disabled={stock.saving || !online}>
          {stock.saving ? "Checking…" : "Retry same change"}
        </button>
      </>}
      {error && <p className="inv-bad" role="alert">{error}</p>}
      <button type="button" onClick={close} disabled={stock.saving}>Back</button>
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
  if (compact) return <small className={"inv-catalog-brief" + (warning ? " inv-warn" : "")}>
    {count ? label + " · " : "Catalog · "}{age}
  </small>;
  return <section className="inv-stack inv-catalog" aria-label="Catalog and photos">
    <div className={"inv-catalog-pill" + (warning ? " inv-warn" : "")} role="status">
      Catalog: {label} · {age}
    </div>
    {error && <small className="inv-warn" role="alert">{error}</small>}
    {!online && <small>{time ? "Offline. Showing the last saved catalog." : "Connect to download inventory."}</small>}
    <button type="button" className="inv-catalog-sync" disabled={!hasKey || !online || syncing || !isEndpoint}
      onClick={() => void service.refresh(true)}><Icon name="sync" size={18} />Sync Catalog</button>
    <p className="inv-cache-stats" role="status">
        Cached photos: {photoCount.toLocaleString("en-US")} / {(info.eligible || 0).toLocaleString("en-US")} eligible{" "}
        ({(photoBytes / 1000000).toFixed(1)} MB)
    </p>
    {photoError && <small className="inv-warn" role="alert">{photoError}</small>}
    <button type="button" className="inv-clear-photos" disabled={clearing}
      onClick={() => void service.photos.clear()}>{clearing ? "Clearing…" : "Clear Photo Cache"}</button>
  </section>;
}

function PartPhoto({ match, thumbnail = false, enlarged = false, onToggleEnlarge }) {
  let src = "";
  try {
    const url = new URL(photoUrl(match));
    if (url.protocol === "https:" && !url.username && !url.password) src = url.href;
  } catch { /* Unsupported links use the fallback. */ }
  if (!thumbnail && !match.hasPhoto && !src) return null;
  return <PartImage key={destinationKey(match) + ":" + match.sku + ":" + src}
    match={match} src={src} thumbnail={thumbnail}
    enlarged={enlarged} onToggleEnlarge={onToggleEnlarge} />;
}

function PartImage({ match, src, thumbnail, enlarged, onToggleEnlarge }) {
  const { photos } = useContext(CatalogContext);
  const id = photoKey(match);
  const sku = match.sku ?? "";
  const sheetId = Number(match.sheetId), row = Number(match.row);
  const anchor = useRef(null), failure = useRef(null);
  const [shown, display] = useState(src ? null : "");
  useEffect(() => {
    const node = anchor.current;
    if (!src || !node) return;
    let visible = !thumbnail || !window.IntersectionObserver;
    let disposed = false, started = false, missing = true, offlinePreview = false, attempt = 0;
    let objectUrl = "", source = "", background = null, observer;
    const item = { sku, sheetId, row, imageUrl: src };
    const driveId = id && src.match(/[?&]id=([A-Za-z0-9_-]+)/)?.[1];
    const fastSrc = driveId && !src.includes("&resourcekey=")
      ? "https://lh3.googleusercontent.com/d/" + driveId + "=w600" : src;
    function paint(url) {
      source = url;
      missing = !url;
      display(url);
    }
    function showBlob(blob) {
      offlinePreview = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      objectUrl = URL.createObjectURL(blob);
      paint(objectUrl);
    }
    function fetchBlob() {
      if (!background && id && navigator.onLine !== false) {
        background = photos.ensure([item]).then(([blob]) => blob).catch(() => null);
      }
      return background;
    }
    function tryBrowserImage() {
      // The browser may still have the thumbnail in its HTTP cache after an
      // IndexedDB miss. Only visible photos get this attempt while offline.
      offlinePreview = navigator.onLine === false;
      paint(fastSrc);
      if (!offlinePreview) void fetchBlob();
    }
    async function start() {
      if (disposed || !visible || started) return;
      started = true;
      const version = ++attempt;
      const blob = id ? await photos.read(item).catch(() => null) : null;
      if (disposed || version !== attempt) return;
      if (blob) { showBlob(blob); return; }
      tryBrowserImage();
    }
    failure.current = async failedUrl => {
      if (disposed || failedUrl !== source) return;
      const version = attempt;
      if (failedUrl === objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = "";
        const recovered = !!background;
        await photos.forget(id);
        if (disposed || version !== attempt) return;
        if (recovered) { paint(""); return; }
        tryBrowserImage();
        return;
      }
      if (failedUrl !== src && navigator.onLine !== false) { paint(src); return; }
      missing = true;
      const blob = await fetchBlob();
      if (disposed || version !== attempt) return;
      if (blob) showBlob(blob);
      else paint("");
    };
    function reconnect() {
      // Warm IndexedDB even if the browser served an offline preview.
      if (!missing && !offlinePreview) return;
      offlinePreview = false;
      attempt++;
      started = false;
      background = null;
      void start();
    }
    if (thumbnail && window.IntersectionObserver) {
      // Observe the stable thumbnail frame, which survives loading/error swaps.
      observer = new IntersectionObserver(entries => {
        visible = entries[entries.length - 1].isIntersecting;
        if (visible) void start();
      }, { root: node.closest(".inv-scroll, .inv-panel"), rootMargin: "48px 0px" });
      observer.observe(node);
    } else void start();
    window.addEventListener("online", reconnect);
    return () => {
      disposed = true;
      observer?.disconnect();
      window.removeEventListener("online", reconnect);
      failure.current = null;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, photos, row, sheetId, sku, src, thumbnail]);

  const photo = shown && <img key={shown} className="inv-photo" src={shown}
    alt={thumbnail ? "" : "Part " + sku + (match.headers ? " · " + partTitle(match) : "")}
    loading="eager" referrerPolicy="no-referrer" decoding="async"
    onError={() => void failure.current?.(shown)} />;
  if (thumbnail) return <span className="inv-image-frame" ref={anchor}>
    {photo || <span className={"inv-placeholder" + (shown === null ? " is-loading" : "")} aria-hidden="true">
      <Icon name="image" size={36} />
    </span>}
  </span>;
  if (!photo) return <span ref={anchor} className="inv-no-photo">
    {shown === null ? "Loading photo…" : navigator.onLine === false ? "Photo not cached" : "Photo unavailable"}
  </span>;
  return (
    <button
      type="button"
      className="inv-zoom"
      aria-expanded={enlarged}
      aria-label={enlarged ? "Shrink photo" : "Enlarge photo"}
      onClick={onToggleEnlarge}
    >
      {photo}
      <span><Icon name={enlarged ? "close" : "search"} size={15} /></span>
    </button>
  );
}

function titleColumn(item) {
  return Number.isInteger(item.titleIndex) ? item.titleIndex : -1;
}

// Keep cart snapshots small and use the current catalog for display.

function partTitle(item) {
  return item.values[titleColumn(item)]?.trim() || item.sku || "Untitled part";
}

function binLabel(item) {
  try { return parseBins(item); } catch { return ""; }
}

function routeOrder(a, b) {
  const left = binLabel(a), right = binLabel(b);
  return Number(!left) - Number(!right) ||
    left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" });
}

function pickTarget({ sku, sheetId, sheetName, row, binSnapshot }) {
  return { sku, sheetId, sheetName, row, binSnapshot };
}

// A cart can be assembled before choosing a reason, including empty bins.
// Deduction limits apply only to outbound movements. Never trim saved counts
// automatically when switching reasons or receiving a fresh catalog.
function pickLimit(item, reason) {
  if (!item || !validDestination(item) || typeof item.sku !== "string" || !DIGITS.test(item.sku) ||
      item.stockIssue || !isNonnegativeInt(item.quantity)) return 0;
  if (!reason) return MAX_DELTA;
  return Math.min(MAX_DELTA, reason === "Restock" ? Number.MAX_SAFE_INTEGER - item.quantity : item.quantity);
}

function cartSelection(lines) {
  lines = lines.filter(line => line.code !== "CONFLICT");
  const pickedLines = lines.filter(line => line.picked);
  const targetLines = pickedLines.length > 0 ? pickedLines : lines;
  const targetUnits = targetLines.reduce((sum, line) => sum + line.count, 0);
  return { pickedCount: pickedLines.length, targetLines, targetUnits };
}

function cartEvent(line, reason) {
  const delta = reason === "Restock" ? line.count : -line.count;
  return { ...pickTarget(line), eventId: makeId(), capturedAt: new Date().toISOString(), delta, reason };
}

function validPick(x) {
  return !!x && (x.logOnly === undefined || x.logOnly === false) && validTicket({ ...x, action: "adjust" });
}

function validCart(record) {
  if (!record || !Array.isArray(record.lines) || record.lines.length > MAX_LINES ||
      typeof record.revision !== "string") return false;
  const targets = new Map();
  for (const line of record.lines) {
    if (!line || !validDestination(line) || typeof line.sku !== "string" || !DIGITS.test(line.sku) ||
        !Number.isSafeInteger(line.count) || line.count < 1 || line.count > MAX_DELTA ||
        typeof line.picked !== "boolean" || typeof line.title !== "string" ||
        typeof line.error !== "string" || typeof line.code !== "string" ||
        targets.has(destinationKey(line))) return false;
    targets.set(destinationKey(line), line);
  }
  const items = record.pending;
  if (items === null) return true;
  if (!Array.isArray(items) || !items.length || items.length > targets.size) return false;
  const picked = cartSelection(record.lines).targetLines;
  if (items.length !== picked.length) return false;
  const eligible = new Set(picked.map(destinationKey));
  const ids = new Set();
  return items.every(x => {
    if (!validPick(x) || ids.has(x.eventId) || x.reason !== items[0].reason) return false;
    const line = targets.get(destinationKey(x));
    if (!sameTarget(line, x) || !eligible.has(destinationKey(x)) || line.count !== Math.abs(x.delta)) return false;
    targets.delete(destinationKey(x));
    ids.add(x.eventId);
    return true;
  });
}

// Require the complete, ordered v4 response before changing the cart or cache.
// A replay's historical after value can differ from the live quantity.
function validPickResponse(data, items, checkOnly) {
  if (!Array.isArray(data.receipts) || data.receipts.length !== items.length) return false;
  let applied = 0, replayed = 0;
  for (let i = 0; i < items.length; i++) {
    const x = items[i], r = data.receipts[i];
    if (!r || !matchingSequence(data, r)) return false;
    if (!sameTarget(r, x) || r.eventId !== x.eventId || r.capturedAt !== x.capturedAt ||
        r.reason !== x.reason || r.delta !== x.delta || typeof r.replayed !== "boolean" ||
        !(r.quantity === null || isNonnegativeInt(r.quantity))) return false;
    if (r.ok === true) {
      if (r.code || r.error || !isNonnegativeInt(r.before) || !isNonnegativeInt(r.after) ||
          r.before + x.delta !== r.after) return false;
      if (r.replayed) replayed++;
      else {
        // A cart merges repeated adds, so there is one event per stock cell.
        if (checkOnly || r.quantity !== r.after) return false;
        applied++;
      }
    } else {
      if (r.ok !== false || r.replayed || r.before !== null || r.after !== null ||
          typeof r.error !== "string" || !r.error.trim() ||
          !["CHANGED", "STOCK", "NEGATIVE", "UNCONFIRMED", "CANCELLED", "CONFLICT"].includes(r.code)) return false;
      if (r.code === "UNCONFIRMED" && !checkOnly) return false;
      if (r.code === "NEGATIVE" && (x.delta >= 0 || !isNonnegativeInt(r.quantity) || r.quantity >= -x.delta)) return false;
      if (["CHANGED", "STOCK"].includes(r.code) && r.quantity !== null) return false;
    }
  }
  return data.applied === applied && data.replayed === replayed;
}

// Receipts have already been matched to the saved events in request order.
// Keep unsubmitted rows byte-for-byte intact, including their checkboxes.
function reconcileCart(ticket, receipts) {
  const results = new Map(receipts.map((receipt, i) =>
    [destinationKey(receipt), { receipt, event: ticket.pending[i] }]));
  let confirmedUnits = 0, failed = 0;
  const remaining = ticket.lines.flatMap(line => {
    const result = results.get(destinationKey(line));
    if (!result) return [line];
    const { receipt, event } = result;
    if (receipt.ok) {
      confirmedUnits += Math.abs(receipt.delta);
      return [];
    }
    failed++;
    if (receipt.code === "CANCELLED") return [{ ...line, code: "", error: "" }];
    const conflict = receipt.code === "CONFLICT";
    return [{ ...line, code: receipt.code, error: receipt.error,
      ...(conflict && { picked: false, conflictId: event.eventId }) }];
  });
  return { remaining, confirmedUnits, failed };
}

const emptyCart = () => ({ revision: "", lines: [], pending: null });
const cartStorageError = "Cannot read or save this cart. Check browser storage and reload before picking.";

// Compare and replace inside the same IndexedDB transaction. A second tab
// cannot turn a stale, already confirmed cart into a new set of event IDs.
async function cartRecord(db, prior, update) {
  return db.run(["cart"], update ? "readwrite" : "readonly", async ({ cart }) => {
    const stored = (await idb(cart.get("current"))) ?? emptyCart();
    if (!validCart(stored)) throw problem(cartStorageError, "STORAGE");
    if (!update) return stored;
    if (stored.revision !== prior.revision) {
      throw problem("The cart changed in another tab. Review the updated list.", "STALE");
    }
    const next = { ...update, revision: makeId() };
    if (!validCart(next)) throw problem("Check the saved cart before continuing.", "STORAGE");
    await idb(cart.put(next, "current"));
    return next;
  });
}

function usePickCart(cache, rows, accessKey, online, beep) {
  const db = useMemo(() => cacheDatabase(PICK_DB), []);
  const [record, setRecord] = useState(null);
  const [selection, setSelection] = useState(null);
  const [notice, setNotice] = useState(null);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const gate = useRef(false), job = useRef(null), channel = useRef(null);
  const readToken = useRef(null), dirty = useRef(false);
  const connected = !!accessKey && rows !== null;
  const pending = record?.pending;
  const reason = connected && record && !pending && selection?.revision === record.revision
    ? selection.value : "";
  const byTarget = useMemo(() => new Map((rows || []).map(row => [destinationKey(row), row])), [rows]);
  const warn = useCallback(text => setNotice({ error: true, text }), []);

  const load = useCallback(async () => {
    if (gate.current) { dirty.current = true; return; }
    const version = {};
    readToken.current = version;
    try {
      const saved = await cartRecord(db);
      if (version === readToken.current) setRecord(saved);
    } catch {
      if (version === readToken.current) { setRecord(null); warn(cartStorageError); }
    }
  }, [db, warn]);

  useEffect(() => {
    void load();
    let bus;
    try {
      bus = new BroadcastChannel(PICK_DB);
      channel.current = bus;
      bus.onmessage = load;
    } catch { /* Resume also checks the revision. */ }
    function resume() { if (!document.hidden) void load(); }
    window.addEventListener("pageshow", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      readToken.current = null;
      bus?.close();
      channel.current = null;
      window.removeEventListener("pageshow", resume);
      document.removeEventListener("visibilitychange", resume);
      job.current?.abort();
      db.close();
    };
  }, [db, load]);

  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = setTimeout(() => setNotice(null), 3500);
    return () => clearTimeout(timer);
  }, [notice]);

  const lines = useMemo(() => {
    if (!record || !connected) return [];
    return record.lines.map(line => {
      const row = byTarget.get(destinationKey(line));
      const current = sameTarget(row, line) ? row : null;
      const limit = pickLimit(current, reason);
      const issue = !current ? "This part or bin changed. Remove it and find the part again." :
        current.stockIssue || (line.count <= limit ? "" : reason === "Restock"
          ? "The resulting stock is too large."
          : "Only " + limit + " available. Reduce the quantity or choose Restock.");
      const resolved = line.code === "NEGATIVE" && current && !current.stockIssue &&
        (reason === "Restock" || current.quantity >= line.count);
      return { ...line, current, limit, issue, error: resolved ? "" : line.error };
    }).sort(routeOrder);
  }, [record, connected, byTarget, reason]);
  const units = lines.reduce((n, line) => n + line.count, 0);
  const { pickedCount, targetLines, targetUnits } = cartSelection(lines);
  const [inspection, setInspection] = useState(null);
  const [typing, setTyping] = useState(false);
  const unresolved = pending && inspection?.revision === record.revision ? inspection.receipts : null;
  const locked = !connected || !record || !!pending || editing || saving;
  const canSubmit = !typing && !!targetUnits && REASONS.includes(reason) && !locked && online && targetLines.every(line =>
    !line.issue && line.count <= line.limit && !["STOCK", "CHANGED"].includes(line.code));

  function chooseReason(value) {
    if (!value) setSelection(null);
    else if (!locked && REASONS.includes(value)) setSelection({ value, revision: record.revision });
  }

  function finish() {
    gate.current = false;
    setSaving(false);
    setEditing(false);
    if (dirty.current) { dirty.current = false; void load(); }
  }

  async function persist(before, next) {
    const saved = await cartRecord(db, before, next);
    setRecord(saved);
    try { channel.current?.postMessage("changed"); } catch { /* Already durable. */ }
    return saved;
  }

  async function edit(next, message) {
    if (gate.current || locked) return;
    gate.current = true;
    readToken.current = null;
    setEditing(true);
    setNotice(null);
    try {
      const saved = await persist(record, { lines: next, pending: null });
      // Keep the current reason through this tab's quantity and checkbox edits.
      // Foreign revisions, a cleared cart and a new session start unselected.
      const expanded = record.lines.some(x => x.picked) && !next.some(x => x.picked);
      setSelection(previous => !expanded && next.length && previous?.revision === record.revision
        ? { ...previous, revision: saved.revision } : null);
      if (message) setNotice({ text: message });
    } catch (error) {
      dirty.current = true;
      warn(error.code === "STALE" ? error.message : cartStorageError);
    } finally { finish(); }
  }

  function availability(item) {
    const row = byTarget.get(destinationKey(item));
    const line = lines.find(x => destinationKey(x) === destinationKey(item));
    const count = line?.count || 0;
    const limit = sameTarget(row, item) ? Math.min(pickLimit(row, reason), pickLimit(item, reason)) : 0;
    const blocked = locked || !limit || count >= limit || (!line && lines.length >= MAX_LINES) ||
      (line && (!sameTarget(item, line) || ["STOCK", "CHANGED", "CONFLICT"].includes(line.code)));
    return { count, blocked: !!blocked, limit };
  }

  function add(item) {
    if (availability(item).blocked) return;
    const existing = record.lines.find(line => sameTarget(item, line));
    const next = existing
      ? record.lines.map(line => line === existing ? resize(line, line.count + 1) : line)
      : [...record.lines, { ...pickTarget(item), title: partTitle(item), picked: false,
          count: 1, code: "", error: "" }];
    void edit(next, item.sku + " added to cart.");
  }

  function resize(line, count) {
    // Unchecking the last picked row here would silently switch to Confirm All.
    return { ...line, count, code: "", error: "" };
  }

  function change(line, action, amount) {
    if (locked) return;
    if (action === "set" && (!Number.isSafeInteger(amount) || amount < 1 || amount > line.limit)) {
      warn(line.limit ? "Enter 1–" + line.limit + " units." : "Choose Restock to add stock.");
      return;
    }
    if (action === "set" && amount === line.count) return;
    const next = record.lines.flatMap(x => {
      if (!sameTarget(x, line)) return [x];
      if (action === "dismiss") return x.code === "CONFLICT" ? [] : [x];
      if (x.code === "CONFLICT") return [x];
      if (action === "remove") return [];
      if (action === "picked") return [{ ...x, picked: !x.picked }];
      const count = action === "set" ? amount : action === -1 ? x.count - 1 : x.count + 1;
      return count > 0 && (count < x.count || count <= line.limit) ? [resize(x, count)] : [x];
    });
    void edit(next, action === "dismiss" ? "Conflict dismissed locally. ScanLog was not changed." : "");
  }

  async function submit(settle = "") {
    if (settle && (!unresolved || !["retry", "cancel"].includes(settle))) return;
    const checking = !!pending;
    if (gate.current || !record || !accessKey || !online || navigator.onLine === false ||
        (!checking && !canSubmit)) return;
    gate.current = true;
    readToken.current = null;
    setSelection(null);
    setSaving(true);
    setNotice(null);
    try {
      await send(checking, settle);
    } catch {
      dirty.current = true;
      warn("Could not open the cart. Review the saved items before trying again.");
    } finally {
      job.current = null;
      finish();
    }
  }

  async function send(checking, settle) {
    let ticket = record, sent = false, recovering = checking;
    try {
      const items = pending || targetLines.map(line => cartEvent(line, reason));
      // A write is allowed only after its exact payload has committed locally.
      if (!checking) ticket = await persist(record, { lines: record.lines, pending: items });
      const controller = new AbortController();
      job.current = controller;
      sent = true;
      const post = extra => request({ action: "batch_adjust", items: JSON.stringify(items), ...extra },
        accessKey, controller);
      let checkOnly = checking && !settle;
      let data;
      const verify = () => {
        if (!validPickResponse(data, items, checkOnly)) throw problem("Unmatched cart receipt.", "PROTOCOL");
      };
      // Check the durable revision in case another tab already reconciled this review.
      if (checking && (await cartRecord(db)).revision !== ticket.revision) {
        throw problem("Cart changed. Review the updated list.", "STALE");
      }
      try {
        data = await post(checkOnly ? { replayOnly: "1" } : settle ? { settle } : {});
      } catch (error) {
        if (!error.rejectedByServer || error.code !== "CONFLICT" || checking) throw error;
        // A pre-write journal mismatch refused this entire new submission.
        // Verify every ID, then close any unlogged siblings before editing.
        recovering = true;
        checkOnly = true;
        data = await post({ replayOnly: "1" });
      }
      verify();
      // A conflict can first appear on a status check after a lost rejection.
      // Close any absent sibling IDs without applying them, then unlock those rows.
      if (checkOnly && data.receipts.some(r => r.code === "CONFLICT") &&
          data.receipts.some(r => r.code === "UNCONFIRMED")) {
        checkOnly = false;
        data = await post({ settle: "cancel" });
        verify();
      }
      if (data.receipts.some(r => r.code === "UNCONFIRMED")) {
        setInspection({ revision: ticket.revision, receipts: data.receipts });
        warn("Some changes are unconfirmed. Retry the original IDs or cancel the missing changes.");
        return;
      }
      setInspection(null);
      const { remaining, confirmedUnits, failed } = reconcileCart(ticket, data.receipts);
      // If a local save fails, leave the durable ticket available for read-only
      // recovery. A cache refresh can never cause another stock change.
      await persist(ticket, { lines: remaining, pending: null });
      try {
        cache.confirmed(data.receipts.filter(r => isNonnegativeInt(r.quantity)));
        if (data.receipts.some(r => r.quantity === null)) void cache.refresh(true);
      } catch { void cache.refresh(true); }
      const cancelled = data.receipts.filter(r => r.code === "CANCELLED").length;
      const conflicts = failed - cancelled;
      const summary = confirmedUnits + (confirmedUnits === 1 ? " unit confirmed." : " units confirmed.");
      setNotice({ error: !!conflicts, text: summary +
        (cancelled ? " Cancelled lines: " + cancelled + "." : "") +
        (conflicts ? " Review " + conflicts + (conflicts === 1 ? " line." : " lines.") : "") });
      beep(conflicts ? "error" : "saved");
    } catch (error) {
      if (error.code === "AUTH") cache.rejected(error);
      // Only an explicit pre-write rejection can release a new submission.
      // Network failures, malformed replies and failed checks keep the ticket.
      if (!recovering && error.rejectedByServer &&
          ["BUSY", "AUTH", "SETUP", "ACTION", "BATCH", "EVENT", "ADJUST", "SKU"].includes(error.code)) {
        try { await persist(ticket, { lines: ticket.lines, pending: null }); }
        catch { dirty.current = true; }
        warn(error.message);
      } else {
        dirty.current = true;
        warn(error.code === "STALE" ? error.message : !sent ? cartStorageError :
          (error.message || "Confirmation unavailable.") + " Check stock changes before retrying.");
      }
      beep("error");
    }
  }

  return { record: connected ? record : null, connected, lines, units, pending: connected && pending,
    reason, chooseReason, pickedCount, targetUnits, setTyping,
    unresolved: connected ? unresolved : null,
    saving, editing, locked, canSubmit, availability, add, change, submit,
    notice: connected ? notice : null, load, byTarget };
}

function CartNotice() {
  const { notice } = useContext(PickContext);
  if (!notice) return null;
  return <p role="status" className={"inv-cart-note " + (notice.error ? "inv-bad" : "inv-good")}>{notice.text}</p>;
}

function CartAdd({ item, compact = false, disabled = false }) {
  const cart = useContext(PickContext);
  const { count, blocked, limit } = cart.availability(item);
  const title = partTitle(item);
  const full = !count && cart.lines.length >= MAX_LINES;
  const note = cart.pending ? "Check stock changes in Cart" : full ? "Cart has 30 lines" :
    count ? count + " in cart" : !limit ? (item.quantity === 0 ? "Out of stock" : "Unavailable") :
    item.quantity === 0 ? "Restock only" : "";
  const label = "Add to Cart · " + title + " · " + item.sku + (note ? " · " + note : "");
  return <button type="button" className={compact ? "inv-quick-add" : "inv-add-cart"}
    aria-label={label} disabled={disabled || blocked} onClick={() => cart.add(item)}>
    <Icon name="plus" size={20} />
    {!compact && <>Add to Cart{note && <small> · {note}</small>}</>}
    {compact && !!count && <span className="inv-added-count">{count}</span>}
  </button>;
}

function PartTile({ item, open, focusRef }) {
  const cart = useContext(PickContext);
  const current = cart.byTarget.get(destinationKey(item));
  const card = sameTarget(current, item) ? current : item;
  const bin = binLabel(card);
  return <article className="inv-part-tile">
    <button type="button" className="inv-result-card" onClick={open} ref={focusRef}>
      <span className="inv-thumb"><PartPhoto match={card} thumbnail /></span>
      <span className="inv-result-title">{partTitle(card)}</span>
      <span className="inv-model">{card.sheetName}</span>
      <span className="inv-tile-id">{card.sku || "No SKU"}{bin && " · " + bin}</span>
      <span className={"inv-tile-stock " + (pickLimit(card, "Shipped") ? "inv-good" : "inv-warn")}>
        <span className="inv-stock-badge">{card.stockIssue || !isNonnegativeInt(card.quantity) ? "Read only" :
          card.quantity === 0 ? "0 in stock · Restock" : card.quantity + " in stock"}</span>
      </span>
    </button>
    <CartAdd item={card} compact />
  </article>;
}

const categoryHeaders = new Set(["category", "group", "type", "system"]);
const cleanLabel = value => value.trim().replace(/\s+/g, " ");
const initialBrowse = { model: "", category: "", limit: PAGE_SIZE };

function groupModels(rows) {
  const groups = new Map();
  for (const row of rows || []) {
    if (!groups.has(row.sheetName)) groups.set(row.sheetName, []);
    groups.get(row.sheetName).push(row);
  }
  return groups;
}

function groupCategories(parts) {
  const groups = new Map(), blanks = [];
  for (const row of parts) {
    const seen = new Set();
    row.headers.forEach((header, i) => {
      if (!categoryHeaders.has(cleanLabel(header).toLowerCase())) return;
      const label = cleanLabel(row.values[i]), id = label.toLowerCase();
      if (!id || seen.has(id)) return;
      seen.add(id);
      if (!groups.has(id)) groups.set(id, { label: id === "all" ? label + " (category)" : label, parts: [] });
      groups.get(id).parts.push(row);
    });
    if (!seen.size) blanks.push(row);
  }
  if (groups.size < 2) return new Map();
  const sorted = new Map([...groups].sort(([, a], [, b]) =>
    a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" })));
  if (blanks.length) sorted.set("", { label: groups.has("other") ? "Uncategorized" : "Other", parts: blanks });
  return new Map([...sorted].map(([id, group]) => [id ? "category:" + id : "uncategorized", group]));
}

function CatalogEmpty({ hasKey, online, connect }) {
  const cache = useContext(CatalogContext);
  const info = useSyncExternalStore(cache.subscribe, cache.snapshot);
  const loading = info.syncing || info.hydrating;
  return <div className="inv-empty inv-stack">
    <Icon name="catalog" size={38} />
    <h2>{!hasKey ? "Connect your inventory" : loading ? "Loading catalog…" :
      info.time ? "No parts in the catalog" : "Catalog unavailable"}</h2>
    <p className="inv-hint" role="status">{!hasKey ? "Enter your access key to browse items and start picking." :
      info.error || (!online ? "Connect to load the catalog on this device." :
        loading ? "Preparing your model list." : "Check the inventory tabs and sync again.")}</p>
    {!loading && hasKey && <button type="button" disabled={!online} onClick={() => void cache.refresh(true)}>
      <Icon name="sync" size={18} />Sync Catalog
    </button>}
    {!loading && <button type="button" className="inv-primary" onClick={connect}>Connection &amp; queue</button>}
  </div>;
}

function Catalog({ rows, hasKey, online, view, setView, open, connect, scroll }) {
  const groups = useMemo(() => groupModels(rows), [rows]);
  const parts = groups.get(view.model);
  const categories = useMemo(() => groupCategories(parts || []), [parts]);
  const category = categories.has(view.category) ? view.category : "";
  const filtered = categories.get(category)?.parts || parts;
  const pane = useRef(null);
  useLayoutEffect(() => {
    const node = pane.current;
    node.scrollTop = scroll.current;
    return () => { scroll.current = node.scrollTop; };
  }, [scroll]);
  function browse(next) {
    pane.current.scrollTop = 0;
    scroll.current = 0;
    setView(next);
  }
  return <section className="inv-scroll inv-browse" ref={pane} aria-label="Catalog">
    <CartNotice />
    {!groups.size ? <CatalogEmpty hasKey={hasKey} online={online} connect={connect} /> :
      !parts ? <>
        <div className="inv-browse-head">
          <h2>Catalog</h2><span className="inv-hint">{groups.size} {groups.size === 1 ? "model" : "models"}</span>
        </div>
        <div className="inv-grid inv-model-grid">
          {Array.from(groups, ([name, list]) => <button key={name} type="button" className="inv-model-card"
            onClick={() => browse({ ...initialBrowse, model: name })}>
            <span className="inv-model-icon"><Icon name="folder" size={36} /></span>
            <strong>{name}</strong>
            <span className="inv-model-meta">{list.length} {list.length === 1 ? "part" : "parts"} <Icon name="arrow" size={17} /></span>
          </button>)}
        </div>
      </> : <>
        <div className="inv-browse-head">
          <button type="button" className="inv-icon" aria-label="Back to catalog" onClick={() => browse(initialBrowse)}>
            <Icon name="left" />
          </button>
          <h2>{view.model}</h2>
          <span className="inv-hint" role="status">{filtered.length} {filtered.length === 1 ? "part" : "parts"}</span>
        </div>
        {!!categories.size && <div className="inv-categories" role="group" aria-label="Part categories">
          {[["", { label: "All" }], ...categories].map(([id, group]) => <button key={id} type="button"
            aria-pressed={category === id} onClick={e => {
              browse({ model: view.model, category: id, limit: PAGE_SIZE });
              e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
            }}>{group.label}</button>)}
        </div>}
        <div className="inv-grid inv-model-parts inv-part-grid">
          {filtered.slice(0, view.limit).map(item => <PartTile key={destinationKey(item)} item={item}
            open={() => open(item)} />)}
        </div>
        {filtered.length > view.limit && <button type="button" className="inv-show-more"
          onClick={() => setView(previous => ({ ...previous, limit: previous.limit + PAGE_SIZE }))}>
          Show more ({filtered.length - view.limit} remaining)
        </button>}
      </>}
  </section>;
}

function CartQuantity({ line, name, disabled }) {
  const { change, setTyping } = useContext(PickContext);
  const [draft, setDraft] = useState(null);
  const cancel = useRef(false);
  const amount = stockAmount(draft || "");
  const invalid = draft !== null && (!amount || amount > line.limit);
  useEffect(() => () => setTyping(false), [setTyping]);
  return <input type="text" inputMode="numeric" pattern="[0-9]*" autoComplete="off"
    aria-label={"Units for " + name} aria-invalid={invalid} enterKeyHint="done"
    disabled={disabled} value={draft ?? line.count}
    onFocus={e => { cancel.current = false; setTyping(true); e.currentTarget.select(); }}
    onChange={e => setDraft(e.target.value)}
    onKeyDown={e => {
      if (e.key === "Escape" || e.key === "Enter") {
        e.preventDefault();
        cancel.current = e.key === "Escape";
        e.currentTarget.blur();
      }
    }}
    onBlur={() => {
      setTyping(false);
      setDraft(null);
      if (draft !== null && !cancel.current) change(line, "set", amount);
    }} />;
}

function PickRow({ line, open }) {
  const { change, locked } = useContext(PickContext);
  const { current, count, limit, picked, sku, sheetName, error, code, issue } = line;
  const conflict = code === "CONFLICT";
  const stale = conflict || code === "CHANGED" || code === "STOCK";
  const errorId = "cart-error-" + line.sheetId + "-" + line.row;
  const title = current ? partTitle(current) : line.title;
  const name = sku + " · " + sheetName + " · " + (binLabel(line) || "Unbinned");
  return <li className={"inv-pick-line" + (picked ? " is-picked" : "") + (error || issue ? " has-conflict" : "")}>
    <div className="inv-pick-top">
      <span className="inv-bin"><Icon name="bin" size={16} />{binLabel(line) || "Unbinned"}</span>
      {!conflict && <button type="button" className="inv-icon inv-remove" disabled={locked} aria-label={"Remove " + name}
        onClick={() => change(line, "remove")}><Icon name="close" size={20} /></button>}
    </div>
    <button type="button" className="inv-pick-details" disabled={!current || locked || stale} onClick={() => open(current)}>
      <span className="inv-thumb">{current ? <PartPhoto match={current} thumbnail /> :
        <span className="inv-placeholder"><Icon name="image" /></span>}</span>
      <span className="inv-pick-info">
        <strong>{title}</strong>
        <span>{sku} · {sheetName}</span>
        {isNonnegativeInt(current?.quantity) && <small>{current.quantity} in stock</small>}
      </span>
    </button>
    <div className="inv-pick-controls">
      <label className="inv-picked">
        <input type="checkbox" checked={picked} disabled={locked || (!picked && (stale || !current))}
          aria-label={"Picked " + name} aria-describedby={error || issue ? errorId : undefined}
          onChange={() => change(line, "picked")} />Picked
      </label>
      <div className="inv-stepper" role="group" aria-label={"Quantity for " + name}>
        <button type="button" disabled={locked || stale || count <= 1} aria-label={"Decrease " + name}
          onClick={() => change(line, -1)}><Icon name="minus" size={18} /></button>
        <CartQuantity line={line} name={name} disabled={locked || stale} />
        <button type="button" disabled={locked || stale || count >= limit} aria-label={"Increase " + name}
          onClick={() => change(line, 1)}><Icon name="plus" size={18} /></button>
      </div>
    </div>
    {(error || issue) && <div role="alert" id={errorId} className="inv-line-error">
      <p className="inv-bad">{error || issue}</p>
      {conflict ? <>
        <small>Event {line.conflictId}. Check ScanLog before entering another change.</small>
        <button type="button" disabled={locked} onClick={() => change(line, "dismiss")}>Dismiss conflicted line</button>
      </> : stale && <small>Remove this line and add the verified part again.</small>}
    </div>}
  </li>;
}

function PickCart({ online, hasKey, open, connect, browse, stock }) {
  const cart = useContext(PickContext);
  const { lines, pending, saving, connected, reason, pickedCount, targetUnits } = cart;
  const checkout = useRef(null);
  const pendingUnits = pending ? pending.reduce((sum, event) => sum + Math.abs(event.delta), 0) : 0;
  const confirmLabel = (pickedCount ? "Confirm Picked" : "Confirm All") +
    " (" + targetUnits + (targetUnits === 1 ? " unit)" : " units)");
  return <section className="inv-scroll inv-pick" aria-label="Warehouse pick cart">
    <div className="inv-browse-head">
      <h2>Pick cart</h2>
      {!!lines.length && <span className="inv-hint" role="status">{pickedCount} / {lines.length} picked</span>}
    </div>
    <CartNotice />
    {!connected ? <CatalogEmpty hasKey={hasKey} online={online} connect={connect} /> :
      !cart.record ? <button type="button" onClick={() => void cart.load()}>Reload cart</button> :
      !lines.length ? <div className="inv-empty inv-stack">
        <Icon name="cart" size={40} />
        <h3>Your cart is empty</h3>
        <p className="inv-hint">Add parts from a model, search result or scan.</p>
        <button type="button" className="inv-primary" onClick={browse}>Browse catalog</button>
      </div> : <>
        {pending && <div className="inv-check-cart inv-stack" role="status">
          <strong>{pending[0].reason} · {pendingUnits} {pendingUnits === 1 ? "unit" : "units"}</strong>
          <p>{saving ? "Waiting for Sheets…" : "Confirmation missing. Check the original IDs without changing stock again."}</p>
        {cart.unresolved && <>
          {cart.unresolved.map(r => <small key={r.eventId}>{r.sku} · {r.replayed ? "Recorded" : r.error}</small>)}
          <button type="button" disabled={!online || saving} onClick={() => void cart.submit("retry")}>
            Retry same changes
          </button>
          <button type="button" disabled={!online || saving} onClick={() => void cart.submit("cancel")}>
            Cancel unconfirmed changes
          </button>
        </>}
          <button type="button" className="inv-primary" disabled={!online || saving} onClick={() => void cart.submit()}>
            {saving ? "Checking…" : "Check stock changes"}
          </button>
        </div>}
      {!pending && <div className="inv-pick-summary">
        <span aria-live="polite">{pickedCount ? "Picked" : "All"} · {targetUnits} {targetUnits === 1 ? "unit" : "units"}
          {reason && " · " + reason}</span>
        <button type="button" onClick={() => {
          checkout.current?.scrollIntoView({ block: "nearest" });
          checkout.current?.focus({ preventScroll: true });
        }}>Review</button>
      </div>}
        <ol className="inv-pick-list">
          {lines.map(line => <PickRow key={destinationKey(line)} line={line} open={open} />)}
        </ol>
        {!online && <p className="inv-warn">Cart saved on this device. Connect to confirm stock.</p>}
        {!pending && <div ref={checkout} tabIndex={-1} className="inv-pick-checkout inv-stack">
          <strong>Reason</strong>
          <ReasonOptions className="inv-pick-reasons" value={reason} onChange={cart.chooseReason}
            disabled={saving || cart.editing} />
          <p className="inv-pick-note inv-hint" role="status">
            {!reason ? SELECT_REASON : !cart.canSubmit && !cart.locked && online
              ? (pickedCount ? "Review the highlighted picked lines." : "Review the highlighted lines.")
              : reason + " · " + signed(reason === "Restock" ? targetUnits : -targetUnits) +
                (targetUnits === 1 ? " unit" : " units")}
          </p>
          {stock.pending && <p className="inv-warn">Check the pending single stock change first.</p>}
          <button type="button" className="inv-primary inv-deduct"
            disabled={!cart.canSubmit || !!stock.pending || stock.saving || stock.loading || !!stock.warning}
            onClick={() => void cart.submit()}>
            {saving ? "Confirming…" : confirmLabel}
          </button>
        </div>}
      </>}
  </section>;
}

// Keep keystrokes local so typing never rerenders a 120-card model.
function ShopSearch({ busy, scan }) {
  const [query, setQuery] = useState("");
  return (
      <form className="inv-search" role="search" onSubmit={e => {
        e.preventDefault();
        if (busy || query.trim().length < 2) return;
        e.currentTarget.querySelector("input").blur();
        void scan("search", query);
      }}>
        <input type="search" aria-label="Search inventory" placeholder="Search SKU, part, model or bin..."
          value={query} onChange={e => setQuery(e.target.value)} disabled={!!busy}
          autoComplete="off" autoCorrect="off" spellCheck={false} enterKeyHint="search" />
        <button type="submit" aria-label="Search" disabled={!!busy || query.trim().length < 2}>
          <Icon name="search" size={20} />Search
        </button>
      </form>
  );
}

function ShopNavigation({ activeTab, select, catalogName }) {
  const cart = useContext(PickContext);
  return <nav className="inv-tabs" aria-label={catalogName}>
    {["catalog", "scan", "cart"].map(tab => <button type="button" key={tab}
      aria-current={activeTab === tab ? "page" : undefined} onClick={() => select(tab)}>
      <Icon name={tab} size={23} />
      {tab === "cart" ? <span aria-live="polite">Cart ({cart.units})</span> : tab === "catalog" ? "Catalog" : "Scan"}
    </button>)}
  </nav>;
}

function ResultsGrid({ data, matches, select, lastIndex, close }) {
  const focusRef = useRef(null);
  const term = data.action === "search" ? data.query : data.sku;
  return <Panel className="inv-results-panel" title={matches.length + " results for “" + term + "”"} close={close} focusRef={focusRef}>
    {data.truncated && <p className="inv-hint">Showing the first {matches.length}. Narrow your search for more.</p>}
    <CartNotice />
    <div className="inv-grid inv-results-grid inv-part-grid">
      {matches.map((match, i) => <PartTile item={match} key={destinationKey(match)}
        open={() => select(i)} focusRef={lastIndex === i ? focusRef : null} />)}
    </div>
  </Panel>;
}

// Keep zoom for this result set. Remount each detail to discard stock drafts,
// release the previous photo URL and prevent old loads replacing a new image.
function LookupResults({ data, close, stock, online, restock, unsure }) {
  const [matches, setMatches] = useState(data.matches);
  const [selectedIndex, select] = useState(matches.length === 1 ? 0 : null);
  const [lastIndex, remember] = useState(null);
  const [enlarged, setEnlarged] = useState(false);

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
    enlarged={enlarged} onToggleEnlarge={() => setEnlarged(value => !value)}
    count={matches.length} data={data} close={close} stock={stock} online={online}
    updateQuantity={updateQuantity} page={next => {
      if (stock.saving) return;
      if (next === null) remember(selectedIndex);
      select(next);
    }} />;
}

function Inventory({ item: selected, index, count, data, close, stock, online, updateQuantity, page,
  restock, unsure, enlarged, onToggleEnlarge }) {
  const cart = useContext(PickContext);
  const fresh = cart.byTarget.get(destinationKey(selected));
  const item = sameTarget(fresh, selected) ? fresh : selected;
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
  const blocked = stock.loading || !!stock.warning || !!unavailable || !online || stock.saving || !!previous || !!cart.pending || cart.saving;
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
    if (stock.warning) return stock.warning;
    if (unavailable) return unavailable;
    if (cart.pending || cart.saving) return "Check the pending stock changes in Cart first.";
    if (!online) return "Connect to change stock.";
    if (previous) return "Resolve the last stock change first.";
    if (customError) return customError;
    if (preview) return reason + " · " + signed(pendingDelta) + (Math.abs(pendingDelta) === 1 ? " unit" : " units");
    if (!reason) return SELECT_REASON;
    if (quantity === 0 && reason !== "Restock") return "Out of stock. Choose Restock to add units.";
    return "Choose a quantity.";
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

  const allResults = count > 1 && <button type="button" className="inv-all-results"
    disabled={stock.saving} onClick={() => page(null)}>All results ({count})</button>;
  return <Panel className="inv-inventory-panel" title="Inventory" headerAction={allResults} close={close} locked={stock.saving}>
    <div className="inv-part">
      <PartPhoto match={item} enlarged={enlarged} onToggleEnlarge={onToggleEnlarge} />
      <div className="inv-identity">
        <strong>{sku || "No SKU"}</strong>
        {unsure && <small className="inv-warn">Check this SKU against the label before confirming.</small>}
        {titleIndex >= 0 && <b>{values[titleIndex]}</b>}
        <div className="inv-model-row">
          <span className="inv-model">{sheetName}</span>
          {link && !stock.saving && <a className="inv-icon inv-sheet-link" href={url}
            target="_blank" rel="noopener noreferrer" aria-label="Open row in Google Sheets"
            title="Open in Google Sheets"><Icon name="external" size={19} /></a>}
        </div>
      </div>
    </div>
    {count > 1 && <div className="inv-pages">
      <button type="button" disabled={!index || stock.saving} onClick={() => page(index - 1)}>Previous</button>
      <span>{index + 1} / {count}{data.truncated ? "+" : ""}</span>
      <button type="button" disabled={index + 1 === count || stock.saving} onClick={() => page(index + 1)}>Next</button>
    </div>}
    {data.truncated && <p className="inv-hint">First {count} results. Narrow your search to see more.</p>}
    <div className="inv-inventory-cart">
      <CartAdd item={item} disabled={stock.saving || !!stock.pending} />
      <CartNotice />
    </div>
    <section className="inv-stock" aria-label="Stock adjustment" aria-busy={stock.saving}>
      <div className="inv-reason-head">
        <strong>Reason</strong>
        <div className="inv-balance" aria-live="polite" aria-atomic="true">
          In stock: <strong>{hasQty ? quantity : "—"}</strong>
          {preview && <span className="inv-good">→ {quantity + pendingDelta}</span>}
        </div>
      </div>
      <ReasonOptions className="inv-reasons" value={reason} onChange={chooseReason} disabled={blocked} />
      {reason && <>
        <div className="inv-presets" role="group" aria-label="Change quantity">
          {PRESETS[reason].map(delta => <button type="button" key={delta}
            disabled={blocked || !canApply(delta)} aria-pressed={!custom && pendingDelta === delta}
            onClick={() => { setCustom(""); setPendingDelta(delta); }}>{signed(delta)}</button>)}
        </div>
        {reason !== "Repair" && <label className={"inv-custom" + (custom && preview ? " is-selected" : "")}>
          Custom {reason === "Restock" ? "+" : "−"}
          <input type="text" inputMode="numeric" pattern="[0-9]*" autoComplete="off" enterKeyHint="done"
            placeholder="1–500" disabled={blocked} value={custom} aria-invalid={!!customError}
            aria-describedby="inv-stock-note" onChange={e => enterCustom(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
        </label>}
      </>}
      <div id="inv-stock-note" role="status" className={"inv-stock-note " +
        (customError || status?.error ? "inv-bad" : status ? "inv-good" : "inv-hint")}>
        {stockNote()}
      </div>
      {reason && <button type="button" className="inv-primary inv-confirm" disabled={blocked || !preview}
        onClick={() => confirmChange()}>Confirm Change</button>}
      {!stock.saving && same && <button type="button" className="inv-retry" disabled={!online}
        onClick={() => confirmChange(true)}>Retry same {signed(previous.delta)} · {previous.reason}</button>}
    </section>
    <dl className="inv-fields">
      {headers.map((name, i) => ((i === qtyIndex && hasQty) || i === titleIndex) ? null :
        <div key={i}><dt>{name}</dt><dd>{values[i] || "—"}</dd></div>)}
    </dl>
    <div className="inv-card-actions">
      <button type="button" className="inv-primary" disabled={stock.saving} onClick={close}>
        {cart.activeTab === "scan" ? <><Icon name="scan" />Scan next</> :
          cart.activeTab === "cart" ? "Back to cart" : "Back to catalog"}
      </button>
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
    const remembered = choices?.find(m => destinationKey(m) === line.target &&
      (!line.targetSnapshot || sameTarget(m, line.targetSnapshot)));
    const needsChoice = !!choices?.length && (choices.length > 1 || !!line.logOnly ||
      (!!line.target && !remembered));
    const match = remembered || (!needsChoice && choices?.length === 1 ? choices[0] : null);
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
    return { line, choices, match, unknown, delta, before, after, item, repeated, issue, needsChoice };
  });
}

function ReceivingLine({ review, index, update, remove, disabled }) {
  const { line, choices, match, unknown, delta, before, after, item, repeated, issue, needsChoice } = review;
  const { sku, amount, unsure } = line;
  const label = "SKU " + sku + ", line " + (index + 1);
  const invalid = !!amount && !delta;
  return <article className="inv-batch-line inv-stack" aria-label={label}>
    <div className="inv-batch-part">
      <span className="inv-thumb">
        <PartPhoto key={match ? destinationKey(match) : "empty"} match={match || {}} thumbnail />
      </span>
      <div className="inv-batch-identity">
        <strong>{match?.title || (unknown ? "Unknown SKU" : choices ? "Select a destination" : "Awaiting lookup")}</strong>
        <span>SKU {sku}</span>
        {match && <span className="inv-model">{match.sheetName}</span>}
        {match && <small>{match.bin ? (/^bin\b/i.test(match.bin) ? "" : "Bin ") + match.bin + " · " : ""}Row {match.row}</small>}
      </div>
      <button type="button" className="inv-icon inv-remove" disabled={disabled}
        aria-label={"Remove " + label} onClick={remove}><Icon name="close" /></button>
    </div>
    {unsure && <small className="inv-warn">Check the printed SKU and quantity. OCR confidence was low.</small>}
    {needsChoice && <label className="inv-destination">
      Destination for {sku}
      <select aria-label={"Destination for " + label} value={match ? line.target : ""} disabled={disabled}
          onChange={e => {
            const target = e.target.value;
            const selected = choices.find(m => destinationKey(m) === target);
            update({ target, targetSnapshot: selected && pickTarget(selected), logOnly: false });
          }}>
        <option value="">Choose model and bin</option>
        {choices.map(m => <option key={destinationKey(m)} value={destinationKey(m)}>
          {m.sheetName} · {m.bin ? m.bin + " · " : ""}Row {m.row} · {m.title}
        </option>)}
      </select>
    </label>}
    {unknown && <div className="inv-unmatched">
      <strong className="inv-warn">Not found in inventory</strong>
      <p>Skip this line or record the delivery in ScanLog without changing stock.</p>
      <div className="inv-batch-options">
        <button type="button" disabled={disabled} aria-pressed={!!line.logOnly}
          onClick={() => update({ logOnly: !line.logOnly, target: "", targetSnapshot: null })}>Log only</button>
        <button type="button" disabled={disabled} onClick={remove}>Skip</button>
      </div>
    </div>}
    <div className="inv-batch-change">
      <div className="inv-batch-preview" aria-live="polite">
        {match && isNonnegativeInt(before) ? <>
          <small>{repeated ? "After prior lines" : "In stock"}</small>
          <strong>{before}{item && <span className="inv-good" aria-label={" to " + after}>
            {" "}<Icon name="arrow" size={16} /> {after}
          </span>}</strong>
        </> : <small>{unknown ? "No stock change" : "Stock unavailable"}</small>}
      </div>
      <label className="inv-batch-qty">Qty +
        <input type="text" inputMode="numeric" pattern="[0-9]*" placeholder="1–500"
          aria-label={"Quantity for " + label} aria-invalid={invalid} autoComplete="off"
          enterKeyHint="done" disabled={disabled} value={amount}
          onChange={e => update({ amount: e.target.value })}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }} />
      </label>
    </div>
    {(issue || invalid) && <small role="alert" className="inv-bad">
      {issue || "Enter a whole number from 1 to 500."}
    </small>}
  </article>;
}

function AccessForm({ hasKey, save, label }) {
  const [draft, edit] = useState("");
  return <form className="inv-stack" onSubmit={e => { e.preventDefault(); if (draft.trim()) save(draft.trim()); }}>
    <label htmlFor="inv-access">{hasKey ? "Replace access key" : "Access key"}</label>
    <input id="inv-access" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
      placeholder="Paste access key" value={draft} onChange={e => edit(e.target.value)} />
    <small>Use the key from Apps Script · Project Settings. It stays in this tab for the session.</small>
    <button type="submit" className="inv-primary" disabled={!draft.trim()}>{label}</button>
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
    <div className="inv-batch inv-stack">
      {source.draft?.warning && <p role="alert" className="inv-warn">{source.draft.warning}</p>}
      {missing && <div className="inv-stack" role="status">
        {!canLookup && <p className="inv-warn">Offline. Reconnect for lookup or save this as a batch draft.</p>}
        {loading && <p>Looking up {single ? lines[0].sku : "inventory"}…</p>}
        {failure && <p className="inv-bad">{failure.message}</p>}
        {needsKey ? <AccessForm hasKey={!!accessKey} label="Save & review"
          save={value => { setAccess(value); retry(n => n + 1); }} /> :
          failure && online && <button type="button" onClick={() => retry(n => n + 1)}>Retry lookup</button>}
      </div>}
      {!single && <>
        <p className="inv-hint">{lines.length} / {MAX_LINES} lines · Check each SKU, destination and quantity.</p>
        {review.map((r, i) => <ReceivingLine key={r.line.eventId} review={r} index={i} disabled={saving}
          update={change => update(r.line.eventId, change)} remove={() => update(r.line.eventId, null)} />)}
        <button type="button" className="inv-batch-add" ref={focus}
          disabled={saving || lines.length >= MAX_LINES} onClick={() => setAdding(true)}>
          + Add SKU manually
        </button>
        <div className="inv-batch-summary inv-stack">
          <p role="status" className={valid ? "inv-good" : "inv-hint"}>
            {valid ? summarize(items) : unresolved ? "Check " + unresolved +
              (unresolved === 1 ? " incomplete line." : " incomplete lines.") : "Add a SKU to begin."}
          </p>
          {valid && !online && <small className="inv-warn">Confirmed batches sync when you reconnect.</small>}
          <button type="button" className="inv-primary inv-confirm" disabled={saving || !valid} onClick={() => save(true)}>
            {saving ? "Saving…" : "Confirm Restock All"}
          </button>
        </div>
      </>}
      {error && <p role="alert" className="inv-bad">{error}</p>}
      {lines.length > 0 && (!single || !loading) && <button type="button" disabled={saving} onClick={() => save(false)}>
        Save as batch draft
      </button>}
    </div>
  </Panel>;
}

function Connection({ batches, hasKey, save, close, pendingFind, pendingQuery, warning, review, online }) {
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
    <div className="inv-stack">
      {warning && <p className="inv-warn" role="alert">{warning}</p>}
      {hasKey && <>
        <CatalogStatus hasKey={hasKey} online={online} />
        <p role="status"><strong>{batches.count ?? "—"} restock batches pending</strong></p>
        {validBatch(batches.head?.items) && <details>
          <summary>Next batch · {summarize(batches.head.items)}</summary>
          {batches.head.items.map(x => <p key={x.eventId}>{x.sku} · +{x.delta} ·
            {x.logOnly ? " Log only" : " " + x.sheetName + " · Row " + x.row}<br />
            <small>{x.eventId}</small></p>)}
        </details>}
        {batches.error && <p className="inv-warn" role="alert">{batches.error}</p>}
        {batches.last && <small>Last confirmed batch · {summarize(batches.last.items)}</small>}
        {batches.drafts.length > 0 && <section className="inv-stack inv-drafts">
          <strong>Drafts · Review before sending</strong>
          {batches.drafts.map(d => <div key={d.id} className="inv-stack">
            {d.warning && <p className="inv-warn">{d.warning}</p>}
            <small>{new Date(d.lines[0].capturedAt).toLocaleString()} · {d.lines.length} lines</small>
            <div className="inv-batch-options">
              <button type="button" onClick={() => review(d)}>Review {d.lines[0].sku}{d.lines.length > 1 && "…"}</button>
              {discard === d.id ? <>
                <button type="button" className="inv-bad" onClick={() => remove(d)}>Delete draft</button>
                <button type="button" onClick={() => setDiscard(null)}>Cancel</button>
              </> : <button type="button" onClick={() => setDiscard(d.id)}>Discard</button>}
            </div>
          </div>)}
        </section>}
        {batches.quarantine.length > 0 && <section className="inv-stack inv-drafts">
          <strong>Quarantined receiving batches</strong>
          {batches.quarantine.map(item => <div key={item.seq} className="inv-stack">
            <p className="inv-bad">{item.quarantine}</p>
            <small>Batch {item.eventId} · Verify ScanLog before dismissing. This removes the local record only.</small>
            {Array.isArray(item.items) && item.items.map((x, i) => <small key={i}>
              {String(x?.sku || "Unknown SKU")} · {String(x?.eventId || "Missing event ID")}
            </small>)}
            {discard === item.seq ? <>
              <button type="button" className="inv-bad" onClick={async () => {
                try { await reviewQueueItem(item); setDiscard(null); batches.notify(); }
                catch { setError("Could not dismiss this batch. Reopen the queue."); }
              }}>Confirm dismissal</button>
              <button type="button" onClick={() => setDiscard(null)}>Cancel</button>
            </> : <button type="button" onClick={() => setDiscard(item.seq)}>Dismiss quarantined batch</button>}
          </div>)}
        </section>}
        {error && <p role="alert" className="inv-bad">{error}</p>}
        <button type="button" disabled={batches.phase === "syncing"} onClick={batches.retry}>Retry sync</button>
        <p className="inv-hint">Confirmed batches stay on this device until verified. Keep this tab open to sync.</p>
      </>}
      <AccessForm hasKey={hasKey} save={save}
        label={pendingFind ? "Save & find " + pendingFind : pendingQuery ? "Save & search" : "Save key"} />
      {hasKey && <button type="button" onClick={() => save("")}>Forget key</button>}
    </div>
  </Panel>;
}

function getSessionKey() {
  try { return sessionStorage.getItem(SCOPE + ":key") || ""; } catch { return ""; }
}

export default function ShopInventory() {
  const video = useRef(null), target = useRef(null), canvas = useRef(null);
  const task = useRef(null);
  const [key, setKey] = useState(getSessionKey);
  const [activeTab, setActiveTab] = useState("catalog");
  const [view, setView] = useState(initialBrowse);
  const scroll = useRef(0);
  const [busy, setBusy] = useState("");
  const [panel, show] = useState(null);
  const [message, report] = useState(null);
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  const sound = useFeedback();
  const cache = useCatalog(key);
  const catalogName = useSyncExternalStore(cache.subscribe, cache.catalogName);
  const rows = useSyncExternalStore(cache.subscribe, cache.rows);
  const cart = usePickCart(cache, rows, key, online, sound.beep);
  const stock = useStock(key, sound.beep, cache);
  const markConfirmed = useCallback((id, warning) => {
    report(prev => prev?.id !== id ? prev : warning ?
      { text: warning + " Open the queue to review.", error: true } :
      { text: prev.summary + " · Confirmed by Sheets", saved: true });
  }, []);
  const batches = useReceiving(key, sound.beep, markConfirmed, cache);
  const camera = useCamera(video, activeTab === "scan");
  const reader = useReader(activeTab === "scan");

  useEffect(() => {
    const original = document.title;
    document.title = catalogName;
    return () => { document.title = original; };
  }, [catalogName]);

  function selectTab(tab) {
    if (tab === activeTab) return;
    // Ignore a late search or recognition result after leaving its screen.
    // Cart writes and the receiving queue live above the tab boundary.
    task.current?.abort();
    task.current = null;
    setBusy("");
    report(null);
    if (activeTab === "cart") cart.chooseReason(null);
    setActiveTab(tab);
  }

  function connect() { show({ type: "sync" }); }
  function openPart(item) {
    if (task.current || !item) return;
    report(null);
    show({ type: "card", data: { action: "find", found: true, sku: item.sku,
      matches: [item], truncated: false } });
  }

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
    if (value !== key) {
      cart.chooseReason(null);
      setView(initialBrowse);
      scroll.current = 0;
    }
    setKey(value);
    if (value === key) { batches.retry(); void cache.refresh(true); }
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
  const pendingCount = key ? batches.count : 0;
  const paused = !!key && batches.phase === "paused";
  const drafts = key ? batches.drafts.length : 0;
  const quarantine = key ? batches.quarantine.length : 0;
  const syncTitle = !key ? "Connect" : paused || quarantine ? "Check sync" : !online ? "Offline"
    : batches.phase === "waiting" ? "Retrying" : batches.phase === "syncing" ? "Syncing"
    : pendingCount === null ? "Queue" : pendingCount ? "Pending" : drafts ? "Drafts" : "Queue empty";
  const warning = !online || !key || paused || batches.phase === "waiting" || drafts > 0 || quarantine > 0;
  return (
    <CatalogContext.Provider value={cache}>
    <PickContext.Provider value={{ ...cart, activeTab }}>
    <main className="inv-app" data-tab={activeTab} onClickCapture={sound.unlock}>
      <header className="inv-bar">
        <div className="inv-brand-stack">
          <span className="inv-brand" title={catalogName}>
            <Icon name={activeTab} size={24} />
            <span className="inv-brand-name">{catalogName}</span>
          </span>
          <CatalogStatus compact hasKey={!!key} online={online} />
        </div>
        <button type="button" className={"inv-sync" + (warning ? " inv-warn" : "")}
          disabled={!!busy || cart.saving} onClick={connect} title="Connection &amp; queue"
          aria-label={"Connection & queue. " + syncTitle + ". " + (pendingCount ?? "Unknown") + " pending, " + drafts + " drafts"}>
          <Icon name="sync" size={17} />
          <span className="inv-sync-label">Connection &amp; queue</span>
          {warning || pendingCount || batches.phase === "syncing" ?
            <span className="inv-sync-state">{syncTitle}{!!pendingCount && " · " + pendingCount}</span> : null}
        </button>
      </header>

      <ShopSearch key={activeTab + (key ? "-connected" : "-guest")} busy={busy} scan={scan} />
      {activeTab !== "scan" && stock.warning && <button type="button" className="inv-warn" onClick={stock.reload}>
        {stock.warning} Retry
      </button>}
      {activeTab !== "scan" && message && <p role="status" className={"inv-global-note " +
        (message.error ? "inv-bad" : message.saved ? "inv-good" : "inv-hint")}>{message.text}</p>}
      {activeTab !== "scan" && stock.pending && !stock.saving && <button type="button" className="inv-warn"
        onClick={() => show({ type: "recover" })}>Check stock change · {stock.pending.sku}</button>}
      {activeTab !== "cart" && cart.pending && !cart.saving && <button type="button" className="inv-warn"
        onClick={() => selectTab("cart")}>Check pending cart changes</button>}

      {activeTab === "catalog" && <Catalog rows={rows} hasKey={!!key} online={online}
        view={view} setView={setView} open={openPart} connect={connect} scroll={scroll} />}
      {activeTab === "cart" && <PickCart online={online} hasKey={!!key} stock={stock} open={openPart}
        connect={connect} browse={() => selectTab("catalog")} />}
      {activeTab === "scan" && <>
      <section className="inv-camera" aria-label="Camera view">
        <video ref={video} autoPlay playsInline muted aria-hidden="true" />
        <div ref={target} className={"inv-target" + (busy === "restock" ? " is-wide" : busy ? " is-reading" : "")} aria-hidden="true" />
        <canvas hidden ref={canvas} />
        <div className="inv-tools">
          <button type="button" aria-pressed={!sound.muted} aria-label="Sound" onClick={sound.toggle}>
            <Icon name={sound.muted ? "mute" : "volume"} size={20} />{sound.muted ? "Muted" : "Sound"}
          </button>
          {camera.light !== null && <button type="button" aria-label="Torch" aria-pressed={camera.light}
            disabled={camera.changing || !!busy} onClick={() => camera.toggle().catch(e => report({ text: e.message, error: true }))}>
            <Icon name="flash" size={20} />{camera.light ? "Light on" : "Torch"}
          </button>}
        </div>
        {cameraNotice && <div className="inv-notice">
          <span>{cameraNotice}</span>
          {camera.state !== "starting" && <button type="button" onClick={camera.restart}>Retry camera</button>}
        </div>}
      </section>

      <footer className="inv-controls">
        <div className="inv-result" role="status" aria-live="polite" aria-atomic="true">
          <span className={message?.error ? "inv-bad" : message?.saved ? "inv-good" : message?.id ? "inv-warn" : ""}>
            {message?.text || (reader.state === "starting" ? "Preparing OCR…" : reader.state === "error" ?
              "OCR unavailable. Use manual entry." : "Find inside the box · Restock uses the full view")}
          </span>
        </div>
        {stock.warning && <button type="button" className="inv-warn" onClick={stock.reload}>
          {stock.warning} Retry
        </button>}
        {paused && <p className="inv-bad">{batches.error} Open the queue above.</p>}
        {drafts > 0 && <button type="button" className="inv-warn" disabled={!!busy}
          onClick={() => show({ type: "sync" })}>Review drafts · {drafts}</button>}
        {stock.pending && <button type="button" className="inv-warn" disabled={!!busy}
          onClick={() => show({ type: "recover" })}>Check stock change · {stock.pending.sku}</button>}
        <Actions busy={busy} disabled={!!busy || !ready} run={scan} />
        <div className="inv-secondary">
          <button type="button" disabled={!!busy} onClick={() => manual()}><Icon name="pad" size={19} />Manual entry</button>
          {reader.state === "error" && <button type="button" onClick={reader.retry}>Retry OCR</button>}
        </div>
      </footer>
      </>}
      <ShopNavigation activeTab={activeTab} select={selectTab} catalogName={catalogName} />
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
      {panel?.type === "sync" && <Connection batches={batches} online={online}
        review={draft => show({ type: "batch", draft, lines: draft.lines })} hasKey={!!key} save={saveKey} close={close} pendingFind={panel.pendingFind} pendingQuery={panel.pendingQuery} warning={panel.warning} />}
    </main>
    </PickContext.Provider>
    </CatalogContext.Provider>
  );
}
