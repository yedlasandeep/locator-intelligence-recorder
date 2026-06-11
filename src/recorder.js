"use strict";

const fs = require("fs/promises");
const path = require("path");
const readline = require("readline");
const { injectedRecorderSource } = require("./injected-recorder");
const { loadRecorderConfig, normalizeRecorderConfig } = require("./loading-config");
const {
  buildLocatorMapItem,
  generateLocatorCandidates,
  makeElementKey
} = require("./locator-generator");
const { loadPlaywright } = require("./playwright-loader");

const VERSION = "0.4.0";

async function recordLocators(options) {
  const recorderConfig = await loadRecorderConfig(options.config);
  const playwright = loadPlaywright();
  const browserType = playwright[options.browser || "chromium"];
  if (!browserType) throw new Error(`Unsupported browser: ${options.browser}`);

  const browser = await browserType.launch({ headless: Boolean(options.headless) });
  const context = await browser.newContext();
  const session = await attachRecorderToContext(context, { startUrl: options.url, config: recorderConfig });
  const page = await context.newPage();

  await page.goto(options.url, { waitUntil: "domcontentloaded" });
  await injectIntoExistingFrames(page, session.injectedSource);

  if (options.timeout && options.timeout > 0) {
    await page.waitForTimeout(options.timeout);
  } else {
    await waitForEnter("Recording. Interact with the browser, then press Enter here to export journey JSON.");
  }

  const recording = await buildJourneyRecording(session);
  await browser.close();

  if (options.out) {
    await fs.mkdir(path.dirname(path.resolve(options.out)), { recursive: true });
    await fs.writeFile(options.out, `${JSON.stringify(recording, null, 2)}\n`, "utf8");
  }

  return recording;
}

async function attachRecorderToContext(context, options = {}) {
  const recorderConfig = normalizeRecorderConfig(options.config || {});
  const state = {
    startUrl: options.startUrl || null,
    context,
    pageCounter: 0,
    eventCounter: 0,
    pages: new Map(),
    pageIds: new WeakMap(),
    rawEvents: [],
    journey: [],
    usedKeys: new Set(),
    elementKeys: new Map(),
    activeBindings: 0,
    pendingOperations: new Set(),
    loadingConfig: recorderConfig.loading,
    loadingRuns: new Map(),
    orphanLoadingEvents: new Map(),
    frameIds: new WeakMap(),
    frameCounter: 0
  };
  state.injectedSource = injectedRecorderSource({ loading: state.loadingConfig });
  state.setupPage = (page, openerPageId = null) => setupPage(state, page, openerPageId);

  await context.exposeBinding("__lirRecordEvent", async (source, payload) => {
    state.activeBindings += 1;
    try {
      const page = source.page;
      const pageId = ensurePage(state, page);
      if (payload.kind === "loading-observation" || payload.kind === "loading-observation-started") {
        await handleLoadingObservation(state, source, payload, pageId);
        return;
      }
      if (payload.kind === "wait") {
        state.journey.push({
          type: "wait",
          waitType: payload.waitType,
          pageId,
          selector: payload.selector,
          url: payload.url,
          startedAt: payload.startedAt,
          timestamp: payload.timestamp || timestamp()
        });
        return;
      }

      if (payload.kind === "dragdrop") {
        await recordDragDrop(state, source, payload, pageId);
        return;
      }

      const iframePath = await framePath(source.frame).catch(() => []);
      const metadata = payload.metadata || {};
      const elementKey = elementKeyFor(state, metadata, payload.action, pageId);
      const candidates = generateLocatorCandidates(metadata);
      const validationPromise = Promise.all(
        candidates.map((candidate) => validateCandidate(source.frame, candidate, payload.action, metadata))
      );
      const event = {
        ...payload,
        id: nextEventId(state),
        pageId,
        elementKey,
        locatorRef: elementKey,
        frameUrl: source.frame.url(),
        iframePath,
        validationResults: []
      };

      state.rawEvents.push(event);
      state.journey.push({
        type: "action",
        id: event.id,
        action: event.action,
        key: event.key || null,
        pageId,
        url: event.url,
        elementKey,
        locatorRef: elementKey,
        modalContext: metadata.modalContext || null,
        timestamp: event.timestamp
      });

      beginLoadingRun(state, source, event);

      const enrichment = validationPromise.then((validationResults) => {
        event.validationResults = applyCaptureValidation(validationResults, metadata.captureValidation);
      });
      state.pendingOperations.add(enrichment);
      enrichment.finally(() => state.pendingOperations.delete(enrichment));
    } finally {
      state.activeBindings -= 1;
    }
  });

  await context.addInitScript(state.injectedSource);

  context.on("page", (page) => {
    const opener = page.opener();
    const openerId = opener ? state.pageIds.get(opener) || null : null;
    setupPage(state, page, openerId).catch(() => {});
  });

  for (const page of context.pages()) {
    await setupPage(state, page, null);
  }

  return state;
}

async function setupPage(state, page, openerPageId) {
  const pageId = ensurePage(state, page, openerPageId);
  const pageInfo = state.pages.get(pageId);
  if (pageInfo.initialized) return pageId;
  pageInfo.initialized = true;

  state.journey.push({
    type: "page-created",
    pageId,
    openerPageId: pageInfo.openerPageId,
    url: page.url(),
    timestamp: timestamp()
  });

  page.on("popup", async (popup) => {
    const popupId = await setupPage(state, popup, pageId);
    state.journey.push({
      type: "popup",
      pageId,
      popupPageId: popupId,
      url: popup.url(),
      timestamp: timestamp()
    });
  });

  page.on("dialog", (dialog) => {
    const id = ensurePage(state, page);
    state.journey.push({
      type: "dialog",
      pageId: id,
      dialogType: dialog.type(),
      message: dialog.message(),
      defaultValue: dialog.defaultValue(),
      handledBy: "accept",
      timestamp: timestamp()
    });
    dialog.accept().catch(() => {});
  });

  page.on("framenavigated", async (frame) => {
    await frame.evaluate(state.injectedSource).catch(() => {});
    await startActiveRunsInFrame(state, page, frame).catch(() => {});
    if (frame !== page.mainFrame()) return;
    const id = ensurePage(state, page);
    const info = state.pages.get(id);
    const toUrl = frame.url();
    const fromUrl = info.url;
    info.url = toUrl;
    info.title = await page.title().catch(() => info.title || "");
    if (fromUrl && fromUrl !== toUrl && fromUrl !== "about:blank") {
      state.journey.push({
        type: "navigation",
        pageId: id,
        fromUrl,
        toUrl,
        timestamp: timestamp()
      });
    }
    await injectIntoExistingFrames(page, state.injectedSource);
  });

  page.on("close", () => {
    const id = ensurePage(state, page);
    const info = state.pages.get(id);
    info.closed = true;
    state.journey.push({
      type: "page-closed",
      pageId: id,
      url: info.url,
      timestamp: timestamp()
    });
  });

  page.on("frameattached", (frame) => {
    startActiveRunsInFrame(state, page, frame).catch(() => {});
  });

  await injectIntoExistingFrames(page, state.injectedSource);
  return pageId;
}

async function buildJourneyRecording(stateOrPage, maybeRawEvents) {
  if (maybeRawEvents) {
    return buildLegacyLocatorMap(stateOrPage, maybeRawEvents);
  }

  const state = stateOrPage;
  await waitForRecorderIdle(state);
  const locatorMap = [];
  for (const event of collapseDuplicateEvents(state.rawEvents)) {
    const item = buildLocatorMapItem(event, event.validationResults || []);
    locatorMap.push({
      ...item,
      pageId: event.pageId,
      url: event.url,
      frameUrl: event.frameUrl
    });
  }

  await refreshPageInfo(state);

  return {
    generatedAt: timestamp(),
    version: VERSION,
    startUrl: state.startUrl,
    pages: Array.from(state.pages.values()).map(({ page, initialized, ...info }) => info),
    journey: state.journey,
    locatorMap
  };
}

async function waitForRecorderIdle(state) {
  const loadingWindow = state.loadingConfig
    ? state.loadingConfig.appearanceTimeoutMs + state.loadingConfig.settleTimeoutMs + state.loadingConfig.quietPeriodMs + 2000
    : 5000;
  const deadline = Date.now() + Math.max(5000, loadingWindow);
  let stableSince = null;
  while (Date.now() < deadline) {
    const activeDetectedLoading = Array.from(state.loadingRuns.values()).some((run) => run.detected);
    if (state.activeBindings === 0 && state.pendingOperations.size === 0 && !activeDetectedLoading) {
      stableSince = stableSince || Date.now();
      if (Date.now() - stableSince >= 150) return;
    } else {
      stableSince = null;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function frameId(state, frame) {
  if (!state.frameIds.has(frame)) {
    state.frameCounter += 1;
    state.frameIds.set(frame, `frame-${state.frameCounter}`);
  }
  return state.frameIds.get(frame);
}

function beginLoadingRun(state, source, event) {
  const token = event.captureToken;
  if (!token || state.loadingRuns.has(token)) return;
  const page = source.page;
  const run = {
    token,
    triggerEventId: event.id,
    pageId: event.pageId,
    page,
    expectedFrames: new Set(),
    completedFrames: new Set(),
    results: [],
    detected: false,
    timer: null
  };
  state.loadingRuns.set(token, run);

  for (const frame of page.frames()) {
    const id = frameId(state, frame);
    run.expectedFrames.add(id);
    if (frame !== source.frame) startObservationInFrame(state, run, frame, false).catch(() => {
      run.completedFrames.add(id);
      maybeFinalizeLoadingRun(state, run);
    });
  }

  const orphaned = state.orphanLoadingEvents.get(token) || [];
  state.orphanLoadingEvents.delete(token);
  for (const item of orphaned) applyLoadingObservation(state, run, item);

  const maximum = state.loadingConfig.appearanceTimeoutMs +
    state.loadingConfig.settleTimeoutMs + state.loadingConfig.quietPeriodMs + 2000;
  run.timer = setTimeout(() => finalizeLoadingRun(state, run), maximum);
  run.timer.unref?.();
}

async function startObservationInFrame(state, run, frame, captureBaseline) {
  if (frame.isDetached()) return;
  const id = frameId(state, frame);
  run.expectedFrames.add(id);
  await frame.evaluate(({ token, captureBaseline }) => {
    if (typeof window.__lirStartLoadingObservation === "function") {
      window.__lirStartLoadingObservation(token, captureBaseline);
    }
  }, { token: run.token, captureBaseline });
}

async function startActiveRunsInFrame(state, page, frame) {
  await frame.evaluate(state.injectedSource).catch(() => {});
  for (const run of state.loadingRuns.values()) {
    if (run.page !== page) continue;
    await startObservationInFrame(state, run, frame, false).catch(() => {});
  }
}

async function handleLoadingObservation(state, source, payload, pageId) {
  const item = {
    payload,
    pageId,
    frameId: frameId(state, source.frame),
    iframePath: await framePath(source.frame).catch(() => [])
  };
  const run = state.loadingRuns.get(payload.captureToken);
  if (!run) {
    const orphaned = state.orphanLoadingEvents.get(payload.captureToken) || [];
    orphaned.push(item);
    state.orphanLoadingEvents.set(payload.captureToken, orphaned);
    return;
  }
  applyLoadingObservation(state, run, item);
}

function applyLoadingObservation(state, run, item) {
  const { payload } = item;
  if (payload.kind === "loading-observation-started") {
    run.detected = true;
    return;
  }
  run.completedFrames.add(item.frameId);
  if (payload.detected) {
    run.detected = true;
    run.results.push({
      ...payload,
      pageId: item.pageId,
      iframePath: item.iframePath,
      indicators: (payload.indicators || []).map((indicator) => ({
        ...indicator,
        context: {
          iframePath: item.iframePath,
          shadowPath: indicator.context?.shadowPath || []
        }
      }))
    });
  }
  maybeFinalizeLoadingRun(state, run);
}

function maybeFinalizeLoadingRun(state, run) {
  if (run.expectedFrames.size > 0 && run.completedFrames.size >= run.expectedFrames.size) {
    finalizeLoadingRun(state, run);
  }
}

function finalizeLoadingRun(state, run) {
  if (state.loadingRuns.get(run.token) !== run) return;
  state.loadingRuns.delete(run.token);
  clearTimeout(run.timer);
  if (!run.results.length) return;

  const indicators = [];
  const seen = new Set();
  for (const result of run.results) {
    for (const indicator of result.indicators || []) {
      const key = JSON.stringify([
        indicator.selector,
        indicator.detectionMethod,
        indicator.context?.iframePath || [],
        indicator.context?.shadowPath || []
      ]);
      if (seen.has(key)) continue;
      seen.add(key);
      indicators.push(indicator);
    }
  }
  if (!indicators.length) return;

  const appearedAt = earliestTimestamp(run.results.map((result) => result.appearedAt));
  const timeout = run.results.some((result) => result.outcome === "timeout");
  const settledAt = timeout ? null : latestTimestamp(run.results.map((result) => result.settledAt));
  const finishedAt = settledAt || latestTimestamp(run.results.map((result) => result.timestamp)) || timestamp();
  const first = indicators[0];
  state.journey.push({
    type: "wait",
    waitType: "loading-indicator",
    pageId: run.pageId,
    triggerEventId: run.triggerEventId,
    selector: first.selector,
    detectionMethod: first.detectionMethod,
    context: first.context,
    appearedAt,
    settledAt,
    durationMs: appearedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(appearedAt)) : 0,
    outcome: timeout ? "timeout" : "settled",
    indicators,
    url: run.page.url(),
    startedAt: earliestTimestamp(run.results.map((result) => result.startedAt)) || appearedAt,
    timestamp: finishedAt
  });
}

function earliestTimestamp(values) {
  return values.filter(Boolean).sort()[0] || null;
}

function latestTimestamp(values) {
  return values.filter(Boolean).sort().at(-1) || null;
}

async function buildLegacyLocatorMap(page, rawEvents) {
  const usedKeys = new Set();
  const items = [];

  for (const event of collapseDuplicateEvents(rawEvents)) {
    event.elementKey = event.elementKey || makeElementKey(event.metadata || {}, event.action, usedKeys);
    const candidates = generateLocatorCandidates(event.metadata || {});
    const frame = findFrame(page, event.frameUrl) || page.mainFrame();
    const validationResults = [];

    for (const candidate of candidates) {
      validationResults.push(await validateCandidate(frame, candidate, event.action, event.metadata || {}));
    }

    items.push(buildLocatorMapItem(event, validationResults));
  }

  return {
    generatedAt: timestamp(),
    version: "0.1.0",
    items
  };
}

async function validateCandidate(frame, candidate, action, metadata = {}) {
  const selector = candidate.selector;
  const locator = resolveCandidateLocator(frame, candidate, metadata.shadowPath || []);
  const result = {
    ...candidate,
    valid: false,
    count: 0,
    visible: false,
    enabled: false,
    requiresJs: false,
    reason: null
  };

  try {
    result.count = await locator.count();
    if (result.count !== 1) {
      result.reason = `matched ${result.count} elements`;
      return result;
    }

    const first = locator.first();
    result.visible = await first.isVisible();
    result.enabled = await first.isEnabled().catch(() => true);
    if (!result.visible || !result.enabled) {
      result.reason = !result.visible ? "not visible" : "not enabled";
      return result;
    }

    if (action === "click" || action === "submit" || action === "dblclick") {
      await first.click({ trial: true, timeout: 1000 }).catch((error) => {
        result.requiresJs = true;
        result.jsReason = shortError(error);
      });
    }
    if (action === "hover") {
      await first.hover({ trial: true, timeout: 1000 }).catch((error) => {
        result.reason = shortError(error);
      });
      if (result.reason) return result;
    }

    result.valid = true;
    return result;
  } catch (error) {
    result.reason = shortError(error);
    return result;
  }
}

async function recordDragDrop(state, source, payload, pageId) {
  const iframePath = await framePath(source.frame).catch(() => []);
  const frameUrl = source.frame.url();
  const sourceMetadata = payload.source.metadata || {};
  const targetMetadata = payload.target.metadata || {};
  const sourceElementKey = elementKeyFor(state, sourceMetadata, "drag-source", pageId);
  const targetElementKey = elementKeyFor(state, targetMetadata, "drop-target", pageId);
  const dragEventId = nextEventId(state);

  const sourceEvent = {
    action: "drag-source",
    timestamp: payload.source.timestamp || payload.timestamp,
    url: payload.source.url || payload.url,
    id: `${dragEventId}-source`,
    pageId,
    elementKey: sourceElementKey,
    locatorRef: sourceElementKey,
    frameUrl,
    iframePath,
    metadata: sourceMetadata,
    validationResults: []
  };
  const targetEvent = {
    action: "drop-target",
    timestamp: payload.target.timestamp || payload.timestamp,
    url: payload.target.url || payload.url,
    id: `${dragEventId}-target`,
    pageId,
    elementKey: targetElementKey,
    locatorRef: targetElementKey,
    frameUrl,
    iframePath,
    metadata: targetMetadata,
    validationResults: []
  };

  state.rawEvents.push(sourceEvent, targetEvent);
  state.journey.push({
    type: "action",
    id: dragEventId,
    action: "dragdrop",
    pageId,
    url: payload.url,
    sourceElementKey,
    sourceLocatorRef: sourceElementKey,
    targetElementKey,
    targetLocatorRef: targetElementKey,
    timestamp: payload.timestamp
  });
  beginLoadingRun(state, source, {
    id: dragEventId,
    pageId,
    captureToken: payload.captureToken
  });

  const enrichment = Promise.all([
    validateMetadataCandidates(source.frame, sourceMetadata, "drag-source"),
    validateMetadataCandidates(source.frame, targetMetadata, "drop-target")
  ]).then(([sourceResults, targetResults]) => {
    sourceEvent.validationResults = sourceResults;
    targetEvent.validationResults = targetResults;
  });
  state.pendingOperations.add(enrichment);
  enrichment.finally(() => state.pendingOperations.delete(enrichment));
}

async function validateMetadataCandidates(frame, metadata, action) {
  const candidates = generateLocatorCandidates(metadata);
  const results = await Promise.all(
    candidates.map((candidate) => validateCandidate(frame, candidate, action, metadata))
  );
  return applyCaptureValidation(results, metadata.captureValidation);
}

function resolveCandidateLocator(frame, candidate, shadowPath) {
  if (candidate.type === "xpath") return frame.locator(`xpath=${candidate.selector}`);
  if (!shadowPath.length) return frame.locator(candidate.selector);

  let scope = frame.locator(stripLocatorPrefix(shadowPath[0]));
  for (const hostSelector of shadowPath.slice(1)) {
    scope = scope.locator(stripLocatorPrefix(hostSelector));
  }
  return scope.locator(candidate.selector);
}

function stripLocatorPrefix(locator) {
  return locator.startsWith("css:") ? locator.slice(4) : locator;
}

function applyCaptureValidation(validationResults, captureValidation = {}) {
  return validationResults.map((result) => {
    const captured = captureValidation[result.locator];
    if (!captured || result.valid || captured.count !== 1 || !captured.visible || !captured.enabled) {
      return result;
    }

    return {
      ...result,
      valid: true,
      count: captured.count,
      visible: captured.visible,
      enabled: captured.enabled,
      reason: "validated at capture time"
    };
  });
}

async function injectIntoExistingFrames(page, source = injectedRecorderSource()) {
  for (const frame of page.frames()) {
    await frame.evaluate(source).catch(() => {});
  }
}

async function framePath(frame) {
  const segments = [];
  let current = frame;
  while (current && current.parentFrame()) {
    const handle = await current.frameElement();
    const selector = await handle.evaluate((element) => {
      const cssEscape = (value) =>
        window.CSS && CSS.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
      if (element.id) return `css:iframe#${cssEscape(element.id)}`;
      const name = element.getAttribute("name");
      if (name) return `css:iframe[name='${String(name).replace(/'/g, "\\'")}']`;
      const title = element.getAttribute("title");
      if (title) return `css:iframe[title='${String(title).replace(/'/g, "\\'")}']`;
      return "css:iframe";
    });
    segments.unshift(selector);
    current = current.parentFrame();
  }
  return segments;
}

function ensurePage(state, page, openerPageId = null) {
  let pageId = state.pageIds.get(page);
  if (pageId) return pageId;

  state.pageCounter += 1;
  pageId = `page-${state.pageCounter}`;
  state.pageIds.set(page, pageId);
  state.pages.set(pageId, {
    id: pageId,
    openerPageId,
    url: page.url(),
    title: "",
    closed: false,
    page,
    initialized: false
  });
  return pageId;
}

async function refreshPageInfo(state) {
  for (const info of state.pages.values()) {
    if (info.closed) continue;
    info.url = info.page.url();
    info.title = await info.page.title().catch(() => info.title || "");
  }
}

function findFrame(page, frameUrl) {
  if (!frameUrl) return null;
  return page.frames().find((frame) => frame.url() === frameUrl) || null;
}

function collapseDuplicateEvents(rawEvents) {
  const seen = new Set();
  const collapsed = [];
  for (const event of rawEvents) {
    const metadata = event.metadata || {};
    const key = [
      event.pageId,
      event.frameUrl,
      metadata.tag,
      metadata.type,
      metadata.id,
      metadata.name,
      metadata.ariaLabel,
      metadata.placeholder,
      metadata.text
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    collapsed.push(event);
  }
  return collapsed;
}

function elementKeyFor(state, metadata, action, pageId) {
  const key = [
    pageId,
    metadata.tag,
    metadata.type,
    metadata.id,
    metadata.name,
    metadata.ariaLabel,
    metadata.placeholder,
    metadata.text
  ].join("|");
  if (state.elementKeys.has(key)) return state.elementKeys.get(key);
  const elementKey = makeElementKey(metadata, action, state.usedKeys);
  state.elementKeys.set(key, elementKey);
  return elementKey;
}

function nextEventId(state) {
  state.eventCounter += 1;
  return `event-${state.eventCounter}`;
}

function waitForEnter(message) {
  if (!process.stdin.isTTY) return Promise.resolve();
  console.log(message);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question("", () => {
      rl.close();
      resolve();
    });
  });
}

function shortError(error) {
  return String(error && error.message ? error.message : error).split("\n")[0].slice(0, 160);
}

function timestamp() {
  return new Date().toISOString();
}

module.exports = {
  attachRecorderToContext,
  buildJourneyRecording,
  buildLocatorMap: buildLegacyLocatorMap,
  recordLocators,
  validateCandidate
};
