/**
 * Scripted mobile measurement (no Lighthouse install required).
 *
 * Drives headless Chrome over CDP with Slow-4G network emulation and 4x CPU
 * throttling, then reports per-route LCP / TBT / CLS and the bytes actually
 * transferred. Every route is measured in its OWN browser context, so the
 * HTTP cache and any service worker start cold each time — otherwise the
 * second route reports zero bytes and a bogus LCP.
 *
 * A separate phase keeps one warm context to prove the PWA shell is served
 * from the service worker on a repeat visit and while offline.
 *
 * Usage:
 *   node scripts/measure-mobile.mjs                    # against :3100
 *   BASE_URL=http://127.0.0.1:3000 node scripts/measure-mobile.mjs
 *   ROUTES=/,/profile node scripts/measure-mobile.mjs
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";

const CHROME =
  process.env.CHROME_PATH ||
  "C:/Program Files/Google/Chrome/Application/chrome.exe";
const DEBUG_PORT = Number(process.env.CHROME_DEBUG_PORT || 9223);
const BASE_URL = process.env.BASE_URL || "http://127.0.0.1:3100";
const ROUTES = (process.env.ROUTES || "/,/profile,/chat")
  .split(",")
  .map((route) => route.trim())
  .filter(Boolean);
const RUNS = Math.max(1, Number(process.env.RUNS || 3));

const SLOW_4G = {
  offline: false,
  latency: 150,
  downloadThroughput: (1.6 * 1024 * 1024) / 8,
  uploadThroughput: (750 * 1024) / 8,
  connectionType: "cellular3g",
};

const OBSERVER = `
(() => {
  const perf = window.__perf = { lcp: 0, fcp: 0, cls: 0, longTasks: [] };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.startTime >= perf.lcp) {
          perf.lcp = entry.startTime;
          const el = entry.element;
          if (el) perf.lcpElement = el.tagName + (el.className ? "." + String(el.className).slice(0, 48) : "");
          perf.lcpUrl = entry.url || perf.lcpUrl || "";
        }
      }
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === "first-contentful-paint") perf.fcp = entry.startTime;
      }
    }).observe({ type: "paint", buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) perf.cls += entry.value;
      }
    }).observe({ type: "layout-shift", buffered: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        perf.longTasks.push({ start: entry.startTime, duration: entry.duration });
      }
    }).observe({ type: "longtask", buffered: true });
  } catch (error) {
    // Older engines: metrics simply stay zero.
  }
})();
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForChrome() {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (response.ok) return (await response.json()).webSocketDebuggerUrl;
    } catch {
      // Not up yet.
    }
    await sleep(250);
  }
  throw new Error("Chrome did not expose a debugging endpoint");
}

function createClient(ws) {
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  ws.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(`${message.method}: ${message.error.message}`));
      else resolve(message.result);
      return;
    }
    for (const handler of listeners.get(message.method) || []) handler(message.params);
  });

  return {
    send(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, handler) {
      const handlers = listeners.get(method) || [];
      handlers.push(handler);
      listeners.set(method, handlers);
    },
    once(method, timeoutMs = 30_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out: ${method}`)), timeoutMs);
        this.on(method, (params) => {
          clearTimeout(timer);
          resolve(params);
        });
      });
    },
    close() {
      try {
        ws.close();
      } catch {
        // Ignore.
      }
    },
  };
}

async function openPage(browser, browserContextId) {
  const { targetId } = await browser.send("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  const list = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
  const target = list.find((entry) => entry.id === targetId);
  if (!target) throw new Error(`No page target ${targetId}`);

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  return { client: createClient(ws), targetId };
}

async function prepare(client) {
  await client.send("Network.enable");
  await client.send("Page.enable");
  await client.send("Performance.enable");
  await client.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    mobile: true,
  });
  await client.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await client.send("Emulation.setCPUThrottlingRate", {
    rate: Number(process.env.CPU_RATE || 4),
  });
  await client.send("Network.emulateNetworkConditions", SLOW_4G);
  await client.send("Network.setCacheDisabled", { cacheDisabled: true });
  await client.send("Page.addScriptToEvaluateOnNewDocument", { source: OBSERVER });
}

function collectTransfers(client) {
  const requests = new Map();
  const transfers = { script: 0, style: 0, document: 0, image: 0, font: 0, other: 0 };
  const perScript = new Map();
  const state = { documentFromServiceWorker: false };

  client.on("Network.requestWillBeSent", ({ requestId, type, request }) => {
    requests.set(requestId, { type, url: request.url });
  });
  client.on("Network.responseReceived", ({ requestId, type, response, fromServiceWorker }) => {
    const meta = requests.get(requestId);
    if (meta && response?.url) meta.url = response.url;
    if (type === "Document" && fromServiceWorker) state.documentFromServiceWorker = true;
  });
  client.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
    const meta = requests.get(requestId);
    if (!meta) return;
    let type = meta.type || "Other";
    const url = meta.url || "";
    if (type === "Other") {
      if (/\.(?:js|mjs)(?:\?|$)/.test(url)) type = "Script";
      else if (/\.css(?:\?|$)/.test(url)) type = "Stylesheet";
    }
    const key =
      type === "Script"
        ? "script"
        : type === "Stylesheet"
          ? "style"
          : type === "Document"
            ? "document"
            : type === "Image"
              ? "image"
              : type === "Font"
                ? "font"
                : "other";
    transfers[key] += encodedDataLength || 0;
    if (key === "script") perScript.set(url, (perScript.get(url) || 0) + (encodedDataLength || 0));
  });

  return { transfers, perScript, state };
}

async function readMetrics(client) {
  const { result } = await client.send("Runtime.evaluate", {
    expression: "JSON.stringify(window.__perf || null)",
    returnByValue: true,
  });
  return JSON.parse(result.value || "null") || { lcp: 0, fcp: 0, cls: 0, longTasks: [] };
}

async function measureFreshRoute(browser, route) {
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  const { client, targetId } = await openPage(browser, browserContextId);
  try {
    await prepare(client);
    const { transfers, perScript, state } = collectTransfers(client);

    const loaded = client.once("Page.loadEventFired");
    await client.send("Page.navigate", { url: `${BASE_URL}${route}` });
    await loaded;
    // Hydration, map tiles, auth round trips and long tasks settle here.
    await sleep(6000);

    const perf = await readMetrics(client);
    const tbt = perf.longTasks
      .filter((task) => task.start >= perf.fcp)
      .reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0);

    const topScripts = [...perScript.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([url, bytes]) => ({ url, kb: Math.round((bytes / 1024) * 10) / 10 }));

    // "Initial JS" is what the app needed to reach LCP. Scripts that start
    // after LCP (deferred SDKs) count towards total bytes, not the budget.
    const { result: resources } = await client.send("Runtime.evaluate", {
      expression: `JSON.stringify(performance.getEntriesByType("resource").map((entry) => ({
        name: entry.name,
        start: entry.startTime,
        end: entry.responseEnd,
        bytes: entry.transferSize,
      })))`,
      returnByValue: true,
    });
    const scriptEntries = (JSON.parse(resources.value || "[]") || []).filter(
      (entry) =>
        /\.(?:js|mjs)(?:\?|$)/.test(entry.name) ||
        entry.initiatorType === "script" ||
        perScript.has(entry.name),
    );
    let jsAtLcp = 0;
    let deferredBytes = 0;
    for (const entry of scriptEntries) {
      const bytes = entry.bytes || perScript.get(entry.name) || 0;
      if (entry.end > 0 && entry.end <= perf.lcp) jsAtLcp += bytes;
      else if (entry.start > perf.lcp) deferredBytes += bytes;
      else jsAtLcp += bytes;
    }

    const total =
      transfers.script + transfers.style + transfers.document + transfers.image + transfers.font + transfers.other;

    return {
      route,
      lcp: Math.round(perf.lcp),
      lcpElement: perf.lcpElement || "",
      lcpUrl: perf.lcpUrl || "",
      fcp: Math.round(perf.fcp),
      tbt: Math.round(tbt),
      cls: Number(perf.cls.toFixed(3)),
      jsKB: Math.round((transfers.script / 1024) * 10) / 10,
      jsAtLcpKB: Math.round((jsAtLcp / 1024) * 10) / 10,
      deferredJsKB: Math.round((deferredBytes / 1024) * 10) / 10,
      cssKB: Math.round((transfers.style / 1024) * 10) / 10,
      docKB: Math.round((transfers.document / 1024) * 10) / 10,
      totalKB: Math.round((total / 1024) * 10) / 10,
      documentFromServiceWorker: state.documentFromServiceWorker,
      topScripts,
    };
  } finally {
    client.close();
    await browser.send("Target.closeTarget", { targetId }).catch(() => {});
    await browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

/**
 * Persists a dark choice, reloads, and reads <html> BEFORE hydration so the
 * "no flash of the wrong theme" claim is checked against the real build.
 */
async function measureThemeReload(browser) {
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  const { client, targetId } = await openPage(browser, browserContextId);
  try {
    await client.send("Page.enable");
    await client.send("Network.enable");
    await client.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await client.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `document.addEventListener("DOMContentLoaded", () => {
        window.__themeAtReady = document.documentElement.className;
        window.__bgAtReady = getComputedStyle(document.body).backgroundColor;
      }, { once: true });`,
    });

    const firstLoad = client.once("Page.loadEventFired");
    await client.send("Page.navigate", { url: `${BASE_URL}/profile` });
    await firstLoad;
    await sleep(1500);

    await client.send("Runtime.evaluate", {
      expression: `localStorage.setItem("norby_theme", "dark")`,
    });

    const reload = client.once("Page.loadEventFired");
    await client.send("Page.reload", { ignoreCache: false });
    await reload;
    await sleep(800);

    const { result } = await client.send("Runtime.evaluate", {
      expression: `JSON.stringify({
        atDomReady: window.__themeAtReady || "",
        bgAtDomReady: window.__bgAtReady || "",
        now: document.documentElement.className,
        colorScheme: document.documentElement.style.colorScheme,
        stored: localStorage.getItem("norby_theme"),
        themeColor: (document.querySelector('meta[name="theme-color"]') || {}).content || "",
      })`,
      returnByValue: true,
    });
    return JSON.parse(result.value);
  } finally {
    client.close();
    await browser.send("Target.closeTarget", { targetId }).catch(() => {});
    await browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

async function measurePwaShell(browser) {
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  const { client, targetId } = await openPage(browser, browserContextId);
  try {
    await prepare(client);
    let { transfers, state } = collectTransfers(client);

    // 1st visit: installs and activates the service worker.
    const firstLoad = client.once("Page.loadEventFired");
    await client.send("Page.navigate", { url: `${BASE_URL}/` });
    await firstLoad;
    await sleep(5000);

    const { result: swState } = await client.send("Runtime.evaluate", {
      expression: `(async () => {
        if (!("serviceWorker" in navigator)) return "unsupported";
        const registration = await navigator.serviceWorker.getRegistration();
        if (!registration) return "no-registration";
        await navigator.serviceWorker.ready;
        return registration.active ? "active" : "inactive";
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });

    // 2nd visit in the SAME context: HTTP cache disabled so only the service
    // worker can explain a cached document.
    await client.send("Network.setCacheDisabled", { cacheDisabled: true });
    const repeatStats = collectTransfers(client);
    const repeatLoad = client.once("Page.loadEventFired");
    await client.send("Page.navigate", { url: `${BASE_URL}/` });
    await repeatLoad;
    await sleep(4000);
    const repeat = await readMetrics(client);
    const { result: repeatNav } = await client.send("Runtime.evaluate", {
      expression: `JSON.stringify((() => {
        const nav = performance.getEntriesByType("navigation")[0] || {};
        return {
          transferSize: nav.transferSize,
          decodedBodySize: nav.decodedBodySize,
          selector: document.documentElement.className,
          controller: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
        };
      })())`,
      returnByValue: true,
    });
    const repeatTotal =
      repeatStats.transfers.script +
      repeatStats.transfers.style +
      repeatStats.transfers.document +
      repeatStats.transfers.image +
      repeatStats.transfers.font +
      repeatStats.transfers.other;

    // 3rd phase: fully offline reload.
    await client.send("Network.emulateNetworkConditions", {
      ...SLOW_4G,
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    const offlineLoad = client.once("Page.loadEventFired", 20_000).catch(() => null);
    await client.send("Page.reload", { ignoreCache: false });
    await offlineLoad;
    await sleep(2500);

    const { result: offline } = await client.send("Runtime.evaluate", {
      expression: `JSON.stringify({
        controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
        text: document.body ? document.body.innerText.replace(/\\s+/g, " ").trim().slice(0, 160) : "",
        heading: document.title || "",
      })`,
      returnByValue: true,
    });

    return {
      swState: swState.value,
      repeatFromSW: repeatStats.state.documentFromServiceWorker,
      repeatJsKB: Math.round((repeatStats.transfers.script / 1024) * 10) / 10,
      repeatTotalKB: Math.round((repeatTotal / 1024) * 10) / 10,
      repeatLcp: Math.round(repeat.lcp),
      repeatNav: JSON.parse(repeatNav.value),
      firstVisitFromSW: state.documentFromServiceWorker,
      offline: JSON.parse(offline.value),
      firstTotalKB: Math.round(
        ((transfers.script + transfers.style + transfers.document + transfers.image + transfers.font + transfers.other) /
          1024) *
          10,
      ) / 10,
    };
  } finally {
    client.close();
    await browser.send("Target.closeTarget", { targetId }).catch(() => {});
    await browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2) return sorted[mid];
  return Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 10) / 10;
};

function combineRuns(route, runs) {
  const med = (key) => median(runs.map((run) => run[key]));
  const byLcp = [...runs].sort((a, b) => a.lcp - b.lcp)[Math.floor(runs.length / 2)];
  return {
    ...byLcp,
    route,
    lcp: med("lcp"),
    fcp: med("fcp"),
    tbt: med("tbt"),
    cls: med("cls"),
    jsAtLcpKB: med("jsAtLcpKB"),
    jsKB: med("jsKB"),
    deferredJsKB: med("deferredJsKB"),
    cssKB: med("cssKB"),
    totalKB: med("totalKB"),
    runs: runs.map((run) => ({ lcp: run.lcp, tbt: run.tbt, jsAtLcpKB: run.jsAtLcpKB })),
  };
}

async function main() {
  const profileDir = mkdtempSync(path.join(tmpdir(), "norby-perf-"));
  const chrome = spawn(
    CHROME,
    [
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${profileDir}`,
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-features=Translate,BackForwardCache",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let browser;
  try {
    const browserWsUrl = await waitForChrome();
    const browserSocket = new WebSocket(browserWsUrl);
    await new Promise((resolve, reject) => {
      browserSocket.on("open", resolve);
      browserSocket.on("error", reject);
    });
    browser = createClient(browserSocket);
    console.log(`Measuring ${ROUTES.length} route(s) at ${JSON.stringify(BASE_URL)}: ${JSON.stringify(ROUTES)}`);

    // Warm the renderer first: a cold Chrome process adds ~1 s to the first
    // route's FCP/LCP and made the first route always look like the worst one.
    const { browserContextId: warmContext } = await browser.send("Target.createBrowserContext", {
      disposeOnDetach: true,
    });
    const { client: warmClient, targetId: warmTarget } = await openPage(browser, warmContext);
    await warmClient.send("Page.enable");
    const warmLoad = warmClient.once("Page.loadEventFired");
    await warmClient.send("Page.navigate", { url: `${BASE_URL}/offline` });
    await warmLoad.catch(() => null);
    await sleep(1200);
    warmClient.close();
    await browser.send("Target.closeTarget", { targetId: warmTarget }).catch(() => {});
    await browser.send("Target.disposeBrowserContext", { browserContextId: warmContext }).catch(() => {});

    const results = [];
    for (const route of ROUTES) {
      const runs = [];
      for (let index = 0; index < RUNS; index += 1) {
        runs.push(await measureFreshRoute(browser, route));
      }
      const row = combineRuns(route, runs);
      results.push(row);
      console.log(`  ${route} runs: ${runs.map((run) => `${run.lcp}ms/${run.jsAtLcpKB}KB`).join("  ")}`);
      console.log(
        `  ${row.route.padEnd(10)} FCP ${String(row.fcp).padStart(5)} ms  LCP ${String(row.lcp).padStart(5)} ms  TBT ${String(row.tbt).padStart(5)} ms  ` +
          `JS@LCP ${String(row.jsAtLcpKB).padStart(6)} KB  JS all ${String(row.jsKB).padStart(6)} KB  total ${String(row.totalKB).padStart(6)} KB  LCP=${row.lcpElement}${row.lcpUrl ? ` <${row.lcpUrl}>` : ""}`,
      );
    }
    for (const row of results) {
      for (const script of row.topScripts) {
        console.log(`      ${String(script.kb).padStart(7)} KB  ${script.url}`);
      }
    }

    const pwa = await measurePwaShell(browser);
    const theme = await measureThemeReload(browser);

    console.log("\nMobile profile — Slow 4G (1.6 Mbps down, 150 ms RTT) + 4x CPU throttle, 390x844 @3x\n");
    console.log(
      ["route", "LCP ms", "TBT ms", "CLS", "JS@LCP", "JS all", "CSS KB", "total KB", "from SW"]
        .map((label) => label.padEnd(11))
        .join(""),
    );
    for (const row of results) {
      console.log(
        [
          row.route,
          row.lcp,
          row.tbt,
          row.cls,
          row.jsAtLcpKB,
          row.jsKB,
          row.cssKB,
          row.totalKB,
          row.documentFromServiceWorker ? "yes" : "no",
        ]
          .map((value) => String(value).padEnd(11))
          .join(""),
      );
    }

    console.log(`\nPWA: service worker ${pwa.swState}; first visit from SW: ${pwa.firstVisitFromSW ? "yes" : "no"}`);
    console.log(
      `PWA repeat visit: document from SW ${pwa.repeatFromSW ? "yes" : "no"}, JS ${pwa.repeatJsKB} KB, total ${pwa.repeatTotalKB} KB, LCP ${pwa.repeatLcp} ms, nav=${JSON.stringify(pwa.repeatNav)}`,
    );
    console.log(
      `PWA offline reload: controller=${pwa.offline.controlled}, title=${JSON.stringify(pwa.offline.heading)}, body=${JSON.stringify(pwa.offline.text.slice(0, 90))}`,
    );

    console.log(
      `Theme reload: persisted=${theme.stored} html@DOMContentLoaded=${JSON.stringify(theme.atDomReady)} bg@DOMContentLoaded=${theme.bgAtDomReady} colorScheme=${theme.colorScheme} themeColor=${theme.themeColor}`,
    );

    console.log(`\nJSON ${JSON.stringify({ routes: results, pwa, theme })}`);
  } finally {
    try {
      await browser?.send("Browser.close");
    } catch {
      // Ignore teardown failures.
    }
    await sleep(600);
    chrome.kill();
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // Windows may still hold the profile directory.
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
