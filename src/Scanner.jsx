// SKU Scanner · Phase 2.5 · Use with the matching Scanner.css and Code.gs.
// Tested locally in Chromium with a simulated camera and Sheets backend.
import { useCallback, useEffect, useRef, useState } from "react";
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
  const timeout = setTimeout(() => controller.abort(), 25000);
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
      const error = problem(data.error || "Sheets rejected the request.", data.code || "SERVER",
        data.retryable === true);
      if (fields.action === "adjust" && data.code === "NEGATIVE") {
        if (data.eventId !== fields.eventId || data.sku !== fields.sku ||
            data.sheetName !== fields.sheetName || data.row !== fields.row) {
          throw problem("Unmatched stock rejection.", "PROTOCOL", true);
        }
        error.quantity = isNonnegativeInt(data.quantity) ? data.quantity : null;
      }
      throw Object.assign(error, { rejectedByServer: true });
    }
    const identity = fields.action === "search" ? "query" : "sku";
    if (data?.ok !== true || data.action !== fields.action || data[identity] !== fields[identity]) {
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

// One IndexedDB record per Add. Only a completed transaction means locally queued.
// Opening a short-lived connection also avoids keeping a stale DB handle after iOS suspends a tab.
function queueStore(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(SCOPE, 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore("pending", { keyPath: "seq", autoIncrement: true });
      store.createIndex("eventId", "eventId", { unique: true });
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      try {
        const tx = db.transaction("pending", mode);
        const result = run(tx.objectStore("pending"));
        tx.oncomplete = () => { db.close(); resolve(result()); };
        tx.onabort = () => { db.close(); reject(tx.error || new Error("Queue aborted.")); };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}

function snapshot() {
  return queueStore("readonly", store => {
    const count = store.count();
    const first = store.openCursor();
    return () => ({ count: count.result, item: first.result?.value });
  });
}

async function persist(sku) {
  const item = { sku, eventId: makeId(), capturedAt: new Date().toISOString() };
  return queueStore("readwrite", store => {
    store.add(item);
    return () => item;
  });
}

function removeConfirmed(item) {
  return queueStore("readwrite", store => {
    const read = store.get(item.seq);
    read.onsuccess = () => {
      if (read.result?.eventId === item.eventId) store.delete(item.seq);
    };
    return () => undefined;
  });
}

function useSync(key, beep, confirmed) {
  const [status, set] = useState({ count: null, phase: "idle" });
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
      if (version === readVersion) patch({ count: info.count, head: info.item });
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
          const { eventId, sku, capturedAt } = item;
          controller = new AbortController();
          const data = await request({ action: "add", sku, eventId, capturedAt }, key, controller);
          if (stopped) return;
          if (data.added !== true || data.eventId !== eventId || data.capturedAt !== capturedAt) {
            throw problem("Unmatched receipt. Check deployment.", "PROTOCOL");
          }
          await removeConfirmed(item);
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
      channel = new BroadcastChannel(SCOPE);
      channel.onmessage = ({ data }) => {
        if (data?.confirmedId) confirmed(data.confirmedId);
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
  }, [key, beep, confirmed]);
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

  async function read(canvas) {
    const ready = start();
    const entry = slot.current;
    try {
      const worker = await ready;
      if (slot.current !== entry) throw new Error("Reader changed");
      const { data } = await deadline(worker.recognize(canvas), 15000);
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
    <button type="button" className="sku-primary sku-add" disabled={disabled} onClick={() => run("add")}>
      <Icon name="plus" />{busy === "add" ? "Adding…" : "Add SKU"}
    </button>
  </div>;
}

function Keypad({ initial, note, busy, close, run, error }) {
  const [value, setValue] = useState(initial);
  const digit = d => { if (!busy) setValue(v => v.length < 5 ? v + d : v); };
  const back = () => { if (!busy) setValue(v => v.slice(0, -1)); };
  return <Panel title={note ? "Check the digits" : "Manual entry"} close={close} onKeyDown={e => {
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
      <Actions busy={busy} disabled={!!busy || !DIGITS.test(value)} run={action => run(action, value)} />
    </div>
  </Panel>;
}

const STOCK_TICKET = SCOPE + ":adjust:v1";
const PRESETS = { Repair: [-1], "Order Shipped": [-1, -2, -3], Restock: [1, 5, 10] };
const REASONS = Object.keys(PRESETS);
const MAX_DELTA = 500;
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
function useStock(accessKey, beep) {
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
      beep("saved");
      return data;
    } catch (error) {
      if (gate.current !== controller) return null;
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

function PartPhoto({ match, thumbnail = false }) {
  const [failed, fail] = useState(false);
  const [large, expand] = useState(false);
  if (!thumbnail && !match.hasPhoto && !match.imageUrl) return null;
  let src;
  try {
    const url = new URL(match.imageUrl);
    if (url.protocol === "https:" && !url.username && !url.password) src = url.href;
  } catch { /* Unsupported links use the fallback. */ }
  if (!src || failed) {
    return thumbnail ? <span className="sku-placeholder" aria-hidden="true"><Icon name="image" size={36} /></span>
      : <span className="sku-no-photo">Photo unavailable</span>;
  }
  const photo = <img className="sku-photo" src={src} alt={thumbnail ? "" : "Part " + (match.sku || "")}
    loading={thumbnail ? "lazy" : "eager"} referrerPolicy="no-referrer" decoding="async" onError={() => fail(true)} />;
  if (thumbnail) return photo;
  return <button type="button" className="sku-zoom" aria-expanded={large}
    aria-label={large ? "Shrink photo" : "Enlarge photo"} onClick={() => expand(!large)}>
    {photo}
    <span><Icon name={large ? "close" : "search"} size={15} /></span>
  </button>;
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
function LookupResults({ data, close, stock, online }) {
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
  return <Inventory key={selectedIndex} item={matches[selectedIndex]} index={selectedIndex}
    count={matches.length} data={data} close={close} stock={stock} online={online}
    updateQuantity={updateQuantity} page={next => {
      if (stock.saving) return;
      if (next === null) remember(selectedIndex);
      select(next);
    }} />;
}

function Inventory({ item, index, count, data, close, stock, online, updateQuantity, page }) {
  const [reason, selectReason] = useState(null);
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


function Connection({ sync, hasKey, save, close, pendingFind, pendingQuery, warning }) {
  const [draft, edit] = useState("");
  return <Panel title="Connection & queue" close={close}>
    <div className="sku-stack">
      <p role="status"><strong>{sync.count ?? "—"} pending</strong>
        {sync.head && <span> · Next SKU {sync.head.sku}</span>}</p>
      {sync.head && <small>Event {sync.head.eventId}</small>}
      {(warning || sync.error) && <p className="sku-warn" role="alert">{warning || sync.error}</p>}
      {sync.last && <p className="sku-hint">Last confirmed by Sheets · {sync.last.sku}</p>}
      {hasKey && <button type="button" disabled={sync.phase === "syncing"} onClick={sync.retry}>Retry sync</button>}
      <p className="sku-hint">Keep this tab open to sync. Pending scans stay in this browser until confirmed. Do not clear site data.</p>
      <form className="sku-stack" onSubmit={e => { e.preventDefault(); if (draft.trim()) save(draft.trim()); }}>
        <label htmlFor="sku-access">{hasKey ? "Replace access key" : "Scanner access key"}</label>
        <input id="sku-access" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
          placeholder="Paste SCANNER_KEY" value={draft} onChange={e => edit(e.target.value)} />
        <small>Use the key from Apps Script · Project Settings. It stays in this tab for the session.</small>
        <button type="submit" className="sku-primary" disabled={!draft.trim()}>
          {pendingFind ? "Save & find " + pendingFind : pendingQuery ? "Save & search" : "Save key"}
        </button>
      </form>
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
  const lastAddTap = useRef(-Infinity);
  const [key, setKey] = useState(getSessionKey);
  const [busy, setBusy] = useState("");
  const [panel, show] = useState(null);
  const [message, report] = useState(null);
  const [online, setOnline] = useState(() => navigator.onLine !== false);
  const sound = useFeedback();
  const [query, setQuery] = useState("");
  const stock = useStock(key, sound.beep);
  const markConfirmed = useCallback(eventId => {
    report(prev => prev?.item?.eventId === eventId ? { ...prev, saved: true } : prev);
  }, []);
  const sync = useSync(key, sound.beep, markConfirmed);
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
  function saveKey(value) {
    try {
      if (value) sessionStorage.setItem(SCOPE + ":key", value);
      else sessionStorage.removeItem(SCOPE + ":key");
    } catch { /* The in-memory key still works for this page. */ }
    setKey(value);
    close();
    if (value === key) sync.retry();
    if (panel?.pendingFind && value) void scan("find", panel.pendingFind, value);
    if (panel?.pendingQuery && value) void scan("search", panel.pendingQuery, value);
  }

  async function scan(action, supplied, useKey = key) {
    if (task.current) return;
    // Ignore the second tap of an accidental double-tap, without deduplicating by SKU.
    if (action === "add") {
      const now = performance.now();
      if (supplied === undefined && now - lastAddTap.current < 320) return;
      lastAddTap.current = now;
    }
    const job = new AbortController();
    task.current = job;
    const active = () => task.current === job;
    setBusy(action);
    report(null);
    const search = action === "search";
    const term = search ? supplied.trim() : "";
    let stage = search ? "search" : "camera", sku = search ? undefined : supplied;
    try {
      if (search && term.length < 2) throw problem("Enter at least two characters.", "QUERY");
      if (!search && sku === undefined) {
        drawTarget(video.current, target.current, canvas.current);
        report({ text: "Reading label…" });
        const { text, confidence } = await reader.read(canvas.current);
        if (!active()) return;
        sku = parseSku(text);
        if (!sku) throw problem("No clear five-digit SKU. Try again or enter it.", "READ");
        try { navigator.vibrate?.(35); } catch { /* Unsupported or disabled. */ }
        if (!Number.isFinite(confidence) || confidence < REVIEW_BELOW) {
          lastAddTap.current = -Infinity;
          manual(sku, "Low confidence. Check or correct the SKU before continuing.");
          return;
        }
      }
      if (!search && !DIGITS.test(sku)) throw problem("Enter exactly five digits.", "SKU");
      if (action === "add") {
        stage = "storage";
        const item = await persist(sku);
        if (!active()) return;
        report({ text: sku + " · Queued on device", item });
        show(null);
        sync.notify();
        return;
      }
      stage = action;
      if (!useKey) { show({ type: "sync", pendingFind: sku, pendingQuery: term }); return; }
      if (navigator.onLine === false) throw problem("Lookups need internet. Add still works offline.", "NETWORK");
      report({ text: search ? "Searching inventory…" : "Finding " + sku + "…" });
      const result = await request(search ? { action, query: term } : { action, sku }, useKey, job);
      if (!active()) return;
      if (result.found === false) throw problem(search ? "No matches. Try fewer words." :
        sku + " was not found in inventory.", "MISSING");
      if (!Array.isArray(result.matches) || !result.matches.length || !result.matches.every(m =>
        m && typeof m.sheetName === "string" && Number.isInteger(m.row) && typeof m.url === "string" &&
        Array.isArray(m.headers) && Array.isArray(m.values) && m.headers.length === m.values.length &&
        m.headers.every(h => typeof h === "string") && m.values.every(v => typeof v === "string")
      )) throw problem("Unexpected inventory response. Check deployment.", "PROTOCOL");
      report(null);
      show({ type: "card", data: result });
      sound.beep("saved");
    } catch (error) {
      if (!active()) return;
      lastAddTap.current = -Infinity;
      if (error.code === "AUTH") show({ type: "sync", pendingFind: sku, pendingQuery: term, warning: error.message });
      const text = stage === "storage"
        ? "Not queued. Check device storage and try again."
        : error.code && typeof error.code === "string" ? error.message
        : stage === "camera" ? "Capture failed. Retry or use manual entry." : "Could not find SKU. Check connection.";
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
  const confirmed = message?.saved;
  const syncTitle = !key ? "Connect" : sync.phase === "paused" ? "Check sync" : !online ? "Offline"
    : sync.phase === "waiting" ? "Retrying" : sync.phase === "syncing" ? "Syncing"
    : sync.count === null ? "Queue" : sync.count ? "Pending" : "Queue empty";
  const warning = !online || !key || ["paused", "waiting"].includes(sync.phase);
  return (
    <main className="sku-app" onClickCapture={sound.unlock}>
      <header className="sku-bar">
        <span className="sku-brand"><Icon name="scan" size={25} />SKU Scanner</span>
        <button type="button" className={"sku-sync" + (warning ? " sku-warn" : "")}
          disabled={!!busy} onClick={() => show({ type: "sync" })} aria-label={syncTitle + ". Connection and queue. " + (sync.count ?? "Unknown") + " pending"}>
          <Icon name="sync" size={17} />{syncTitle}{!!sync.count && " · " + sync.count}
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
        <div ref={target} className={"sku-target" + (busy ? " is-reading" : "")} aria-hidden="true" />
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
          <span className={message?.error ? "sku-bad" : confirmed ? "sku-good" : message?.item ? "sku-warn" : ""}>
            {confirmed ? message.item.sku + " · Saved to Sheets" : message?.text ||
              (reader.state === "starting" ? "Preparing OCR…" : reader.state === "error" ?
                "OCR unavailable. Use manual entry." : "Center one five-digit SKU in the box")}
          </span>
        </div>
        {sync.phase === "paused" && <p className="sku-bad">{sync.error} Open the queue above.</p>}
        {stock.pending && <button type="button" className="sku-warn" disabled={!!busy}
          onClick={() => show({ type: "recover" })}>Check stock change · {stock.pending.sku}</button>}
        <Actions busy={busy} disabled={!!busy || !ready} run={scan} />
        <div className="sku-secondary">
          <button type="button" disabled={!!busy} onClick={() => manual()}><Icon name="pad" size={19} />Manual entry</button>
          {reader.state === "error" && <button type="button" onClick={reader.retry}>Retry OCR</button>}
        </div>
      </footer>
      {panel?.type === "manual" && <Keypad {...panel} close={close} busy={busy} run={scan} error={message?.error ? message.text : ""} />}
      {panel?.type === "card" && <LookupResults data={panel.data} stock={stock} online={online} close={close} />}
      {panel?.type === "recover" && <Recovery stock={stock} online={online} close={close} done={receipt => {
        show(null);
        report({ text: receipt.sku + " · Stock change confirmed. " +
          (receipt.quantity === null ? "Look up again." : "In stock: " + receipt.quantity) });
      }} />}
      {panel?.type === "sync" && <Connection sync={sync} hasKey={!!key} save={saveKey} close={close} pendingFind={panel.pendingFind} pendingQuery={panel.pendingQuery} warning={panel.warning} />}
    </main>
  );
}