"use strict";

const fs = require("fs/promises");
const path = require("path");
const readline = require("readline");
const { loadPlaywright } = require("./playwright-loader");

const REPORT_VERSION = "0.3.0";
const STATUSES = ["durable", "acceptable", "weak", "ambiguous", "broken", "unvalidated"];

async function validateRecording(options) {
  const inputPath = path.resolve(options.input);
  const recording = JSON.parse(await fs.readFile(inputPath, "utf8"));
  const playwright = loadPlaywright();
  const browserType = playwright[options.browser || "chromium"];
  if (!browserType) throw new Error(`Unsupported browser: ${options.browser}`);
  if ((options.manualAuth || options.guided) && options.headless !== false) {
    throw new Error(`${options.guided ? "Guided validation" : "Manual authentication"} requires a headed browser`);
  }
  if (options.guided && options.manualAuth) {
    throw new Error("Use either --guided or --manual-auth, not both");
  }
  if (options.manualAuth && !process.stdin.isTTY && !options.manualAuthReady) {
    throw new Error("Manual authentication requires an interactive terminal");
  }
  if (options.guided && !process.stdin.isTTY && !options.guidedController) {
    throw new Error("Guided validation requires an interactive terminal");
  }

  const browser = await browserType.launch({ headless: options.headless !== false });
  const context = await browser.newContext();
  const page = await context.newPage();
  let results = [];
  try {
    if (options.guided) {
      const startUrl = recording.startUrl || firstRecordedUrl(recording);
      if (!startUrl) throw new Error("Guided validation requires recording.startUrl or a locator URL");
      await page.goto(startUrl, { waitUntil: "domcontentloaded", timeout: options.navigationTimeout || 30000 });
      const guided = await validateGuided(context, page, recording.locatorMap || recording.items || [], options);
      results = guided.results;
      options.guidedCheckpoints = guided.checkpoints;
    } else if (options.manualAuth) {
      const loginUrl = recording.startUrl || firstRecordedUrl(recording);
      if (!loginUrl) throw new Error("Manual authentication requires recording.startUrl or a locator URL");
      await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: options.navigationTimeout || 30000 });
      if (options.manualAuthReady) await options.manualAuthReady(page);
      else await waitForEnter("Complete login in the browser, then press Enter to begin validation.");
    }

    if (!options.guided) {
      results = await validateGroups(page, recording.locatorMap || recording.items || [], {
        ...options,
        authenticationUrl: recording.startUrl || null
      });
    }
  } finally {
    await context.close();
    await browser.close();
  }

  const report = {
    version: REPORT_VERSION,
    sourceRecording: inputPath,
    sourceVersion: recording.version || "unknown",
    validatedAt: new Date().toISOString(),
    authentication: {
      mode: options.guided ? "guided-manual-in-memory" : options.manualAuth ? "manual-in-memory" : "none",
      persisted: false
    },
    validation: options.guided ? {
      mode: "guided-checkpoints",
      automaticNavigation: false,
      automaticReload: false
    } : {
      mode: "automatic-durability",
      automaticNavigation: true,
      automaticReload: true
    },
    ...(options.guided ? { checkpoints: options.guidedCheckpoints || [] } : {}),
    summary: summarize(results),
    results
  };

  if (options.report) {
    const reportPath = path.resolve(options.report);
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  return report;
}

async function validateGuided(context, initialPage, items, options) {
  const prepared = items.map(prepareItem);
  for (const entry of prepared) {
    entry.result.url = sanitizeUrl(entry.result.url);
    entry.observations = [];
  }
  const checkpoints = [];
  const pageIds = new WeakMap();
  let nextPageId = 1;
  const pageIdFor = (page) => {
    if (!pageIds.has(page)) pageIds.set(page, `page-${nextPageId++}`);
    return pageIds.get(page);
  };
  pageIdFor(initialPage);
  context.on("page", pageIdFor);

  const checkpoint = async (requestedPage = null) => {
    const page = requestedPage && !requestedPage.isClosed()
      ? requestedPage
      : await focusedPage(context, initialPage);
    if (!page || page.isClosed()) throw new Error("No open browser page is available for this checkpoint");
    await waitForRender(page, options.renderWait);
    const currentUrl = page.url();
    const matching = prepared.filter((entry) => urlsMatchForGuided(entry.item.url || entry.item.frameUrl, currentUrl));
    const checkpointId = `checkpoint-${checkpoints.length + 1}`;
    let observed = 0;
    let valid = 0;
    let ambiguous = 0;

    for (const entry of matching) {
      const pass = await validatePass(page, entry.item, entry.candidates, entry.fingerprint, checkpointId);
      const present = pass.results.some((candidate) => candidate.count > 0);
      if (!present) continue;
      const observation = { checkpointId, summary: pass.summary, results: pass.results };
      entry.observations.push(observation);
      observed += 1;
      if (pass.results.some((candidate) => candidate.valid)) valid += 1;
      else if (pass.results.some((candidate) => candidate.count > 1)) ambiguous += 1;
    }

    const record = {
      id: checkpointId,
      timestamp: new Date().toISOString(),
      url: sanitizeUrl(currentUrl),
      pageId: pageIdFor(page),
      counts: { matched: matching.length, observed, valid, ambiguous }
    };
    checkpoints.push(record);
    return record;
  };

  if (options.guidedController) {
    await options.guidedController({ context, page: initialPage, checkpoint });
  } else {
    await guidedCommandLoop(checkpoint);
  }

  for (const entry of prepared) finalizeGuidedResult(entry);
  return { results: prepared.map((entry) => entry.result), checkpoints };
}

async function focusedPage(context, fallback) {
  const pages = context.pages().filter((page) => !page.isClosed());
  for (const page of [...pages].reverse()) {
    const focused = await page.evaluate(() => document.hasFocus()).catch(() => false);
    if (focused) return page;
  }
  for (const page of [...pages].reverse()) {
    const visible = await page.evaluate(() => document.visibilityState === "visible").catch(() => false);
    if (visible) return page;
  }
  return pages.includes(fallback) ? fallback : pages.at(-1) || null;
}

function finalizeGuidedResult(entry) {
  const { result, candidates, observations } = entry;
  result.passes = observations.map((observation) => observation.summary);
  result.observations = observations.map((observation) => ({
    checkpointId: observation.checkpointId,
    ...observation.summary
  }));
  if (!observations.length) {
    result.reasons = ["locator was not encountered at a guided checkpoint"];
    return;
  }

  result.candidates = candidates.map((candidate, index) => {
    const passes = observations.map((observation) => observation.results[index]);
    const succeeded = passes.filter((pass) => pass.valid);
    const similarities = succeeded.map((pass) => pass.fingerprintSimilarity).filter(Number.isFinite);
    return {
      ...candidate,
      passesSucceeded: succeeded.length,
      ambiguous: passes.some((pass) => pass.count > 1),
      broken: !succeeded.length && passes.some((pass) => pass.count === 1 || (pass.reason && !/^matched 0 elements$/.test(pass.reason))),
      visible: succeeded.length > 0 && succeeded.every((pass) => pass.visible),
      enabled: succeeded.length > 0 && succeeded.every((pass) => pass.enabled),
      fingerprintSimilarity: similarities.length
        ? Number((similarities.reduce((sum, value) => sum + value, 0) / similarities.length).toFixed(2))
        : null,
      passes: passes.map(({ locator, strategy, score, actualFingerprint, ...pass }) => pass)
    };
  });

  const recommendation = chooseRecommendation(result.candidates);
  result.recommended = recommendation ? recommendation.locator : null;
  result.fingerprintSimilarity = recommendation ? recommendation.fingerprintSimilarity : null;
  const successfulCheckpoints = recommendation ? recommendation.passesSucceeded : 0;
  const hadFailedObservation = recommendation
    ? result.candidates.find((candidate) => candidate.locator === recommendation.locator).passes.length > successfulCheckpoints
    : false;

  if (!recommendation) {
    result.status = result.candidates.some((candidate) => candidate.ambiguous) ? "ambiguous" : "broken";
    result.reasons = [result.status === "ambiguous"
      ? "all encountered candidates were ambiguous"
      : "encountered candidates failed visibility, enabled, context, or fingerprint checks"];
  } else if (hadFailedObservation || (recommendation.fingerprintSimilarity != null && recommendation.fingerprintSimilarity < 0.75) || result.dynamicSignals.length) {
    result.status = "weak";
    result.reasons = hadFailedObservation ? ["recommended locator was inconsistent across guided checkpoints"] : ["recommended locator has low durability signals"];
  } else if (successfulCheckpoints >= 2 && result.fingerprintCoverage === "full") {
    result.status = "durable";
    result.reasons = [];
  } else {
    result.status = "acceptable";
    result.reasons = successfulCheckpoints < 2
      ? ["locator was successfully observed at one guided checkpoint"]
      : ["source recording has no full element fingerprint"];
  }
}

function urlsMatchForGuided(recordedValue, currentValue) {
  if (!recordedValue || !currentValue) return false;
  if (recordedValue === currentValue) return true;
  const recorded = safeUrl(recordedValue);
  const current = safeUrl(currentValue);
  return Boolean(recorded && current && recorded.origin === current.origin && recorded.pathname === current.pathname);
}

function sanitizeUrl(value) {
  const parsed = safeUrl(value);
  if (!parsed) return value || null;
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

async function guidedCommandLoop(checkpoint) {
  console.log("Guided validation is ready. Focus the desired page/state and press Enter to checkpoint it. Type done to finish.");
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for await (const line of terminal) {
      if (line.trim().toLowerCase() === "done") break;
      const result = await checkpoint();
      console.log(`Captured ${result.id}: observed=${result.counts.observed}, valid=${result.counts.valid}, ambiguous=${result.counts.ambiguous}`);
      console.log("Press Enter for another checkpoint, or type done to finish.");
    }
  } finally {
    terminal.close();
  }
}

async function validateGroups(page, items, options) {
  const groups = groupItemsByUrl(items);
  const results = [];

  for (const [url, group] of groups) {
    const prepared = group.map(prepareItem);
    if (!url) {
      for (const entry of prepared) entry.result.reasons.push("missing target URL");
      results.push(...prepared.map((entry) => entry.result));
      continue;
    }

    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: options.navigationTimeout || 30000 });
      await waitForRender(page, options.renderWait);
      if (options.manualAuth && authenticationUnavailable(url, page.url(), options.authenticationUrl)) {
        markAuthenticationUnavailable(prepared);
        results.push(...prepared.map((entry) => entry.result));
        continue;
      }

      for (const entry of prepared) {
        entry.clean = await validatePass(page, entry.item, entry.candidates, entry.fingerprint, "clean-session");
        entry.result.passes.push(entry.clean.summary);
      }

      await page.reload({ waitUntil: "domcontentloaded", timeout: options.navigationTimeout || 30000 });
      await waitForRender(page, options.renderWait);
      if (options.manualAuth && authenticationUnavailable(url, page.url(), options.authenticationUrl)) {
        markAuthenticationUnavailable(prepared);
        results.push(...prepared.map((entry) => entry.result));
        continue;
      }

      for (const entry of prepared) {
        const reloaded = await validatePass(page, entry.item, entry.candidates, entry.fingerprint, "after-reload");
        entry.result.passes.push(reloaded.summary);
        finalizeResult(entry.result, entry.candidates, entry.clean.results, reloaded.results);
      }
    } catch (error) {
      for (const entry of prepared) {
        entry.result.status = "unvalidated";
        entry.result.reasons.push(shortError(error));
      }
    }

    results.push(...prepared.map((entry) => entry.result));
  }

  return results;
}

function prepareItem(item) {
  const candidates = collectCandidates(item);
  const fingerprint = item.fingerprint || deriveLegacyFingerprint(item);
  const result = {
    elementKey: item.elementKey,
    pageId: item.pageId || null,
    url: item.url || item.frameUrl || null,
    status: "unvalidated",
    recommended: null,
    fingerprintSimilarity: null,
    fingerprintCoverage: item.fingerprint ? "full" : "limited",
    dynamicSignals: detectDynamicSignals(item, fingerprint),
    passes: [],
    candidates: [],
    reasons: []
  };

  if (!candidates.length) result.reasons.push("no exportable locator candidates");
  return { item, candidates, fingerprint, result, clean: null };
}

function finalizeResult(result, candidates, cleanResults, reloadResults) {
  if (!candidates.length) return;
  result.candidates = mergeCandidatePasses(candidates, cleanResults, reloadResults);
  result.dynamicSignals = Array.from(new Set([
    ...result.dynamicSignals,
    ...detectCrossPassChanges(result.candidates)
  ]));
  const recommendation = chooseRecommendation(result.candidates);
  result.recommended = recommendation ? recommendation.locator : null;
  result.fingerprintSimilarity = recommendation ? recommendation.fingerprintSimilarity : null;
  result.status = classifyHealth(result, recommendation);
  result.reasons = healthReasons(result, recommendation);
}

function groupItemsByUrl(items) {
  const groups = new Map();
  for (const item of items) {
    const url = item.url || item.frameUrl || null;
    if (!groups.has(url)) groups.set(url, []);
    groups.get(url).push(item);
  }
  return groups;
}

function firstRecordedUrl(recording) {
  const item = (recording.locatorMap || recording.items || []).find((entry) => entry.url || entry.frameUrl);
  return item ? item.url || item.frameUrl : null;
}

function authenticationUnavailable(requestedUrl, actualUrl, authenticationUrl) {
  if (!actualUrl || actualUrl === "about:blank") return true;
  const requested = safeUrl(requestedUrl);
  const actual = safeUrl(actualUrl);
  if (!requested || !actual) return false;
  const login = safeUrl(authenticationUrl);
  if (login && samePage(actual, login) && !samePage(requested, login)) return true;
  const loginPattern = /\b(login|log-in|signin|sign-in|authenticate|authentication|sso)\b/i;
  return loginPattern.test(actual.pathname) && !loginPattern.test(requested.pathname);
}

function samePage(left, right) {
  return left.origin === right.origin && left.pathname === right.pathname;
}

function markAuthenticationUnavailable(entries) {
  for (const entry of entries) {
    entry.result.status = "unvalidated";
    entry.result.reasons = ["authentication/session unavailable"];
  }
}

function safeUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

async function validatePass(page, item, candidates, fingerprint, name) {
  const results = [];
  for (const candidate of candidates) {
    results.push(await validateLocator(page, item, candidate, fingerprint));
  }
  const best = chooseRecommendation(results.map((entry) => ({ ...entry, passesSucceeded: entry.valid ? 1 : 0 })));
  return {
    summary: {
      name,
      count: best ? best.count : 0,
      visible: best ? best.visible : false,
      enabled: best ? best.enabled : false,
      locator: best ? best.locator : null,
      fingerprintSimilarity: best ? best.fingerprintSimilarity : null
    },
    results
  };
}

async function validateLocator(page, item, candidate, fingerprint) {
  const base = {
    locator: candidate.locator,
    strategy: candidate.strategy,
    score: candidate.score,
    valid: false,
    count: 0,
    visible: false,
    enabled: false,
    fingerprintSimilarity: null,
    actualFingerprint: null,
    reason: null
  };

  if (isPositionalXPath(candidate.locator)) {
    return { ...base, reason: "positional XPath is diagnostic-only" };
  }
  if ((item.context?.shadowPath || []).length && candidate.locator.startsWith("xpath:")) {
    return { ...base, reason: "XPath cannot cross an open Shadow DOM boundary" };
  }

  try {
    const locator = resolveLocator(page, item, candidate.locator);
    base.count = await locator.count();
    if (base.count !== 1) {
      base.reason = `matched ${base.count} elements`;
      return base;
    }
    const first = locator.first();
    base.visible = await first.isVisible();
    base.enabled = await first.isEnabled().catch(() => true);
    const actual = await first.evaluate(elementFingerprint);
    base.actualFingerprint = actual;
    base.fingerprintSimilarity = fingerprint ? compareFingerprints(fingerprint, actual) : null;
    base.valid = base.visible && base.enabled && (base.fingerprintSimilarity == null || base.fingerprintSimilarity >= 0.55);
    if (!base.valid) {
      base.reason = !base.visible
        ? "not visible"
        : !base.enabled
          ? "not enabled"
          : "fingerprint similarity below threshold";
    }
    return base;
  } catch (error) {
    return { ...base, reason: shortError(error) };
  }
}

function resolveLocator(page, item, locatorValue) {
  let scope = page;
  for (const framePath of item.context?.iframePath || []) {
    scope = scope.frameLocator(stripPrefix(framePath));
  }
  for (const shadowPath of item.context?.shadowPath || []) {
    scope = scope.locator(stripPrefix(shadowPath));
  }
  if (locatorValue.startsWith("xpath:")) return scope.locator(`xpath=${locatorValue.slice(6)}`);
  return scope.locator(stripPrefix(locatorValue));
}

function collectCandidates(item) {
  const validation = item.validation || [];
  const byLocator = new Map();
  const add = (locator, strategy = null, score = null, preferred = false) => {
    if (!locator || isPositionalXPath(locator)) return;
    strategy = strategy || inferStrategy(locator);
    score = score ?? inferScore(strategy);
    const existing = byLocator.get(locator);
    if (existing) {
      existing.score = Math.max(existing.score, score || 0);
      existing.preferred = existing.preferred || preferred;
      if (strategy) existing.strategy = strategy;
      return;
    }
    byLocator.set(locator, { locator, strategy, score, preferred });
  };
  add(item.locators?.primary, null, null, true);
  for (const locator of item.locators?.fallbacks || []) add(locator);
  for (const entry of validation) add(entry.locator, entry.strategy, entry.score);
  return Array.from(byLocator.values()).sort((a, b) => Number(b.preferred) - Number(a.preferred) || b.score - a.score);
}

function mergeCandidatePasses(candidates, cleanResults, reloadResults) {
  return candidates.map((candidate, index) => {
    const passes = [cleanResults[index], reloadResults[index]];
    const succeeded = passes.filter((pass) => pass.valid);
    const similarities = succeeded.map((pass) => pass.fingerprintSimilarity).filter(Number.isFinite);
    return {
      ...candidate,
      passesSucceeded: succeeded.length,
      ambiguous: passes.some((pass) => pass.count > 1),
      broken: passes.every((pass) => pass.count === 0),
      visible: succeeded.every((pass) => pass.visible),
      enabled: succeeded.every((pass) => pass.enabled),
      fingerprintSimilarity: similarities.length
        ? Number((similarities.reduce((sum, value) => sum + value, 0) / similarities.length).toFixed(2))
        : null,
      passes: passes.map(({ locator, strategy, score, ...pass }) => pass)
    };
  });
}

function chooseRecommendation(candidates) {
  return candidates
    .filter((candidate) => candidate.passesSucceeded > 0 && !candidate.ambiguous && !isPositionalXPath(candidate.locator))
    .sort((a, b) =>
      b.passesSucceeded - a.passesSucceeded ||
      (b.fingerprintSimilarity || 0) - (a.fingerprintSimilarity || 0) ||
      Number(b.preferred) - Number(a.preferred) ||
      b.score - a.score
    )[0] || null;
}

function classifyHealth(result, recommendation) {
  if (!recommendation) {
    if (result.candidates.some((candidate) => candidate.ambiguous)) return "ambiguous";
    if (result.candidates.length) return "broken";
    return "unvalidated";
  }
  if (recommendation.passesSucceeded === 2) {
    if (result.fingerprintCoverage === "full" && recommendation.fingerprintSimilarity >= 0.85 && !result.dynamicSignals.length) {
      return "durable";
    }
    return result.fingerprintCoverage === "limited" || result.dynamicSignals.length ? "acceptable" : "durable";
  }
  return "weak";
}

function healthReasons(result, recommendation) {
  const reasons = [];
  if (!recommendation) {
    if (result.status === "ambiguous") reasons.push("all usable candidates matched multiple elements in at least one pass");
    else reasons.push("no candidate passed uniqueness, visibility, enabled, and fingerprint checks");
  } else {
    if (recommendation.passesSucceeded < 2) reasons.push("recommended locator did not pass both validation runs");
    if (result.fingerprintCoverage === "limited") reasons.push("source recording has no full element fingerprint");
    if (result.dynamicSignals.length) reasons.push(`dynamic signals: ${result.dynamicSignals.join(", ")}`);
  }
  return reasons;
}

function compareFingerprints(expected, actual) {
  const checks = [
    weightedMatch(expected.tag, actual.tag, 3),
    weightedMatch(expected.type, actual.type, 2),
    weightedMatch(expected.role, actual.role, 2),
    weightedMatch(expected.ariaLabel, actual.ariaLabel, 3),
    weightedMatch(expected.labelText, actual.labelText, 3),
    weightedMatch(expected.placeholder, actual.placeholder, 2),
    weightedMatch(expected.name, actual.name, 2),
    weightedMatch(expected.text, actual.text, 2, true)
  ].filter(Boolean);
  if (!checks.length) return null;
  const totalWeight = checks.reduce((sum, check) => sum + check.weight, 0);
  return Number((checks.reduce((sum, check) => sum + check.value * check.weight, 0) / totalWeight).toFixed(2));
}

function weightedMatch(expected, actual, weight, fuzzy = false) {
  if (!expected) return null;
  const left = normalize(expected);
  const right = normalize(actual);
  const value = fuzzy ? textSimilarity(left, right) : left === right ? 1 : 0;
  return { weight, value };
}

function textSimilarity(left, right) {
  if (left === right) return 1;
  if (!left || !right) return 0;
  if (left.includes(right) || right.includes(left)) return 0.75;
  const leftWords = new Set(left.split(" "));
  const rightWords = new Set(right.split(" "));
  const overlap = [...leftWords].filter((word) => rightWords.has(word)).length;
  return overlap / Math.max(leftWords.size, rightWords.size);
}

function deriveLegacyFingerprint(item) {
  const type = item.entityType && !["button", "a", "div", "span", "element"].includes(item.entityType)
    ? item.entityType
    : null;
  return { tag: null, type, role: null, text: null, ariaLabel: null, labelText: null, placeholder: null, name: null };
}

function detectDynamicSignals(item, fingerprint) {
  const signals = [];
  if (fingerprint.id && isDynamicValue(fingerprint.id)) signals.push("dynamic-id");
  if ((fingerprint.cssClasses || []).some(isDynamicValue)) signals.push("dynamic-class");
  if ((item.validation || []).some((entry) => /generated|dynamic/i.test(entry.reason || ""))) signals.push("recorded-dynamic-warning");
  return signals;
}

function detectCrossPassChanges(candidates) {
  const signals = [];
  for (const candidate of candidates) {
    const fingerprints = candidate.passes.map((pass) => pass.actualFingerprint).filter(Boolean);
    if (fingerprints.length < 2) continue;
    if (fingerprints[0].id !== fingerprints[1].id) signals.push("id-changed-between-passes");
    if (JSON.stringify(fingerprints[0].cssClasses || []) !== JSON.stringify(fingerprints[1].cssClasses || [])) {
      signals.push("classes-changed-between-passes");
    }
  }
  return signals;
}

function isDynamicValue(value) {
  return /[0-9a-f]{8,}/i.test(value) || /\d{5,}/.test(value) || /^(css|sc)-[a-z0-9]{4,}$/i.test(value);
}

function inferStrategy(locator = "") {
  if (!locator) return "unknown";
  if (locator.startsWith("css:#")) return "stable-id";
  if (locator.includes("data-testid")) return "data-testid";
  if (locator.startsWith("xpath:")) return "xpath";
  return "css";
}

function inferScore(strategy = "unknown") {
  if (strategy === "data-testid") return 100;
  if (strategy === "stable-id") return 90;
  if (strategy.includes("xpath")) return 60;
  return 50;
}

function isPositionalXPath(locator = "") {
  return locator.startsWith("xpath://body/") || locator.startsWith("xpath://html/");
}

function stripPrefix(locator) {
  return locator.startsWith("css:") ? locator.slice(4) : locator;
}

function summarize(results) {
  const summary = Object.fromEntries(STATUSES.map((status) => [status, 0]));
  for (const result of results) summary[result.status] += 1;
  return summary;
}

async function waitForRender(page, renderWait = 250) {
  if (renderWait > 0) await page.waitForTimeout(renderWait);
}

function waitForEnter(message) {
  console.log(message);
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    terminal.question("", () => {
      terminal.close();
      resolve();
    });
  });
}

function elementFingerprint(element) {
  const normalizeText = (value) => String(value || "").replace(/\s+/g, " ").trim().slice(0, 160);
  let labelText = null;
  const root = element.getRootNode ? element.getRootNode() : document;
  if (element.id && root.querySelector) {
    const label = root.querySelector(`label[for="${CSS.escape(element.id)}"]`);
    if (label) labelText = normalizeText(label.innerText || label.textContent);
  }
  const implicit = element.closest ? element.closest("label") : null;
  if (!labelText && implicit) labelText = normalizeText(implicit.innerText || implicit.textContent);
  return {
    tag: element.tagName.toLowerCase(),
    type: element.getAttribute("type"),
    role: element.getAttribute("role"),
    text: normalizeText(element.innerText || element.textContent),
    ariaLabel: element.getAttribute("aria-label"),
    labelText,
    placeholder: element.getAttribute("placeholder"),
    id: element.id || null,
    name: element.getAttribute("name"),
    cssClasses: Array.from(element.classList || [])
  };
}

function normalize(value) {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function shortError(error) {
  return String(error?.message || error).split("\n")[0].slice(0, 240);
}

function hasBlockingFailures(report) {
  return report.summary.broken > 0 || report.summary.ambiguous > 0;
}

module.exports = {
  collectCandidates,
  compareFingerprints,
  hasBlockingFailures,
  sanitizeUrl,
  validateRecording
};
