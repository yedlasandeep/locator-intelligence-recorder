"use strict";

function injectedRecorderSource(options = {}) {
  const serializedLoadingConfig = JSON.stringify(options.loading || {
    includeDefaults: true,
    selectors: [],
    appearanceTimeoutMs: 10000,
    settleTimeoutMs: 30000,
    quietPeriodMs: 250
  });
  return `(() => {
    if (window.__locatorIntelligenceRecorderInstalled) return;
    window.__locatorIntelligenceRecorderInstalled = true;

    const actions = ["click", "dblclick", "input", "change", "select", "keydown", "submit"];
    const automationAttrs = ["data-testid", "data-test", "data-qa", "data-cy", "automation-id"];
    const loadingConfig = ${serializedLoadingConfig};
    const inputTimers = new WeakMap();
    const hoverTimers = new WeakMap();
    const recordedKeys = new Set(["Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
    const loadingRuns = new Map();
    const loadingElementIds = new WeakMap();
    let loadingElementCounter = 0;
    let loadingTokenCounter = 0;
    let latestLoadingBaseline = null;
    let loadingBaselineDirty = true;
    const loadingBaselineObservers = [];
    let dragState = null;

    function normalizeText(value) {
      return String(value || "").replace(/\\s+/g, " ").trim();
    }

    function cssIdent(value) {
      if (window.CSS && CSS.escape) return CSS.escape(value);
      return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\\\$&");
    }

    function cssString(value) {
      return String(value).replace(/\\\\/g, "\\\\\\\\").replace(/'/g, "\\\\'");
    }

    function selectorFor(element) {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
      for (const attr of automationAttrs) {
        const value = element.getAttribute(attr);
        if (value) return "css:[" + attr + "='" + cssString(value) + "']";
      }
      if (element.id) return "css:#" + cssIdent(element.id);
      const tag = element.tagName.toLowerCase();
      const name = element.getAttribute("name");
      if (name) return "css:" + tag + "[name='" + cssString(name) + "']";
      return "css:" + tag;
    }

    function relativeXPath(element) {
      if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
      const segments = [];
      let current = element;
      while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
        const tag = current.tagName.toLowerCase();
        const siblings = Array.from(current.parentElement ? current.parentElement.children : [])
          .filter((child) => child.tagName === current.tagName);
        const index = siblings.length > 1 ? "[" + (siblings.indexOf(current) + 1) + "]" : "";
        segments.unshift(tag + index);
        current = current.parentElement;
      }
      return "//" + segments.join("/");
    }

    function labelTextFor(element) {
      if (!element) return null;
      const root = element.getRootNode ? element.getRootNode() : document;
      if (element.id) {
        const explicit = root.querySelector
          ? root.querySelector("label[for='" + cssString(element.id) + "']")
          : null;
        if (explicit) return normalizeText(explicit.innerText || explicit.textContent);
      }
      const implicit = element.closest ? element.closest("label") : null;
      return implicit ? normalizeText(implicit.innerText || implicit.textContent) : null;
    }

    function shadowPathFor(event) {
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      return path
        .filter((node) => node && node.shadowRoot)
        .map(selectorFor)
        .filter(Boolean)
        .reverse();
    }

    function modalContextFor(element) {
      const modal = element.closest
        ? element.closest("dialog, [role='dialog'], [aria-modal='true'], .modal")
        : null;
      if (!modal) return null;
      return {
        tag: modal.tagName.toLowerCase(),
        id: modal.id || null,
        role: modal.getAttribute("role"),
        ariaLabel: modal.getAttribute("aria-label"),
        text: normalizeText(modal.innerText || modal.textContent).slice(0, 120),
        selector: selectorFor(modal)
      };
    }

    function captureValidationFor(element, attrs) {
      const tag = element.tagName.toLowerCase();
      const root = element.getRootNode ? element.getRootNode() : document;
      const locators = [];
      for (const attr of automationAttrs) {
        if (attrs[attr]) locators.push("css:[" + attr + "='" + cssString(attrs[attr]) + "']");
      }
      if (element.id) locators.push("css:#" + cssIdent(element.id));
      const name = element.getAttribute("name");
      if (name) locators.push("css:" + tag + "[name='" + cssString(name) + "']");
      const ariaLabel = element.getAttribute("aria-label");
      if (ariaLabel) locators.push("css:" + tag + "[aria-label='" + cssString(ariaLabel) + "']");
      const placeholder = element.getAttribute("placeholder");
      if (placeholder) locators.push("css:" + tag + "[placeholder='" + cssString(placeholder) + "']");
      const type = element.getAttribute("type");
      if (type) locators.push("css:" + tag + "[type='" + cssString(type) + "']");

      const result = {};
      for (const locator of locators) {
        const selector = locator.slice("css:".length);
        const matches = root.querySelectorAll ? Array.from(root.querySelectorAll(selector)) : [];
        result[locator] = {
          count: matches.length,
          visible: matches.length === 1 ? isVisible(matches[0]) : false,
          enabled: matches.length === 1 ? isEnabled(matches[0]) : false
        };
      }
      return result;
    }

    function isVisible(element) {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return Boolean(rect.width && rect.height && style.visibility !== "hidden" && style.display !== "none");
    }

    function isEnabled(element) {
      return !element.disabled && element.getAttribute("aria-disabled") !== "true";
    }

    function metadataFor(element, event) {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      const attrs = {};
      for (const attr of automationAttrs) {
        const value = element.getAttribute(attr);
        if (value) attrs[attr] = value;
      }
      const parent = element.parentElement;
      const container = element.closest
        ? element.closest("form, fieldset, section, article, nav, main, [role], [data-testid], [data-test], [data-qa]")
        : null;
      return {
        tag: element.tagName.toLowerCase(),
        text: normalizeText(element.innerText || element.textContent),
        id: element.id || null,
        name: element.getAttribute("name"),
        type: element.getAttribute("type"),
        role: element.getAttribute("role"),
        ariaLabel: element.getAttribute("aria-label"),
        placeholder: element.getAttribute("placeholder"),
        labelText: labelTextFor(element),
        attributes: attrs,
        cssClasses: Array.from(element.classList || []),
        parentContext: parent ? {
          tag: parent.tagName.toLowerCase(),
          id: parent.id || null,
          role: parent.getAttribute("role"),
          text: normalizeText(parent.innerText || parent.textContent).slice(0, 120)
        } : null,
        containerContext: container && container !== element ? {
          tag: container.tagName.toLowerCase(),
          id: container.id || null,
          role: container.getAttribute("role"),
          ariaLabel: container.getAttribute("aria-label"),
          selector: selectorFor(container),
          text: normalizeText(container.innerText || container.textContent).slice(0, 160)
        } : null,
        visible: Boolean(rect.width && rect.height && style.visibility !== "hidden" && style.display !== "none"),
        enabled: !element.disabled && element.getAttribute("aria-disabled") !== "true",
        modalContext: modalContextFor(element),
        captureValidation: captureValidationFor(element, attrs),
        shadowPath: shadowPathFor(event),
        relativeXPath: relativeXPath(element)
      };
    }

    function nearestActionElement(target) {
      if (!target || target.nodeType !== Node.ELEMENT_NODE) return null;
      return target.closest("button, input, textarea, select, option, a, [role], [contenteditable], label") || target;
    }

    function isEditableTarget(target) {
      if (!target || target.nodeType !== Node.ELEMENT_NODE) return false;
      const tag = target.tagName.toLowerCase();
      return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
    }

    function newLoadingToken() {
      loadingTokenCounter += 1;
      return Date.now().toString(36) + "-" + loadingTokenCounter.toString(36);
    }

    function loadingElementId(element) {
      if (!loadingElementIds.has(element)) {
        loadingElementCounter += 1;
        loadingElementIds.set(element, loadingElementCounter);
      }
      return loadingElementIds.get(element);
    }

    function shadowRoots() {
      const roots = [{ root: document, shadowPath: [] }];
      for (let index = 0; index < roots.length; index += 1) {
        const entry = roots[index];
        const elements = entry.root.querySelectorAll ? entry.root.querySelectorAll("*") : [];
        for (const element of elements) {
          if (!element.shadowRoot) continue;
          roots.push({
            root: element.shadowRoot,
            shadowPath: entry.shadowPath.concat(selectorFor(element))
          });
        }
      }
      return roots;
    }

    function isLoadingVisible(element) {
      if (!element || !element.isConnected) return false;
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      if (rect.width < 8 || rect.height < 8) return false;
      return rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    }

    function customLoadingSelector(element) {
      for (const selector of loadingConfig.selectors || []) {
        try {
          if (element.matches(selector)) return selector;
        } catch {}
      }
      return null;
    }

    function loadingDetectionMethod(element, style, rect) {
      const custom = customLoadingSelector(element);
      if (custom) return { method: "custom-selector", matchedSelector: custom };
      if (!loadingConfig.includeDefaults) return null;

      const role = element.getAttribute("role");
      const ariaBusy = element.getAttribute("aria-busy");
      const ariaLive = element.getAttribute("aria-live");
      if (ariaBusy === "true" || role === "progressbar" || (role === "status" && ariaLive && ariaLive !== "off")) {
        return { method: "semantic", matchedSelector: selectorFor(element) };
      }

      const identity = [
        element.id,
        element.className,
        element.getAttribute("data-state"),
        element.getAttribute("data-loading"),
        element.getAttribute("aria-label")
      ].filter((value) => typeof value === "string").join(" ");
      if (/\\b(load(ing|er)?|spinner|progress|busy|wait|skeleton|shimmer|backdrop)\\b/i.test(identity)) {
        return { method: /skeleton|shimmer/i.test(identity) ? "skeleton" : "loader-name", matchedSelector: selectorFor(element) };
      }

      const viewportArea = Math.max(1, innerWidth * innerHeight);
      const coverage = Math.min(rect.width, innerWidth) * Math.min(rect.height, innerHeight) / viewportArea;
      const zIndex = Number.parseInt(style.zIndex, 10) || 0;
      if ((style.position === "fixed" || style.position === "absolute") && coverage >= 0.2 &&
          (zIndex >= 10 || style.pointerEvents !== "none")) {
        return { method: "blocking-overlay", matchedSelector: selectorFor(element) };
      }

      const animationName = style.animationName || "none";
      const repeatedShapes = element.children && element.children.length >= 3;
      if (animationName !== "none" && repeatedShapes && coverage >= 0.02) {
        return { method: "animated-skeleton", matchedSelector: selectorFor(element) };
      }
      return null;
    }

    function visibleLoadingCandidates() {
      const candidates = new Map();
      for (const entry of shadowRoots()) {
        const elements = entry.root.querySelectorAll ? entry.root.querySelectorAll("*") : [];
        for (const element of elements) {
          if (!isLoadingVisible(element)) continue;
          const rect = element.getBoundingClientRect();
          const style = window.getComputedStyle(element);
          const detection = loadingDetectionMethod(element, style, rect);
          if (!detection) continue;
          const id = loadingElementId(element);
          candidates.set(id, {
            id,
            element,
            selector: detection.matchedSelector || selectorFor(element),
            detectionMethod: detection.method,
            context: { shadowPath: entry.shadowPath }
          });
        }
      }
      return candidates;
    }

    function startLoadingObservation(token, captureBaseline = false) {
      if (!token || loadingRuns.has(token)) return;
      const currentBaseline = new Set(visibleLoadingCandidates().keys());
      const baseline = captureBaseline
        ? currentBaseline
        : new Set(latestLoadingBaseline || currentBaseline);
      const started = Date.now();
      const run = {
        token,
        started,
        startedAt: new Date(started).toISOString(),
        baseline,
        indicators: new Map(),
        firstAppearedAt: null,
        reportedStart: false,
        quietSince: null,
        dirty: true,
        observers: [],
        timer: null
      };
      loadingRuns.set(token, run);

      const observeRoots = () => {
        for (const entry of shadowRoots()) {
          if (run.observers.some((item) => item.root === entry.root)) continue;
          const observer = new MutationObserver(() => { run.dirty = true; });
          observer.observe(entry.root, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ["class", "style", "hidden", "role", "aria-busy", "aria-live", "data-state", "data-loading"]
          });
          run.observers.push({ root: entry.root, observer });
        }
      };

      const finish = (outcome) => {
        if (!loadingRuns.has(token)) return;
        loadingRuns.delete(token);
        window.clearInterval(run.timer);
        for (const item of run.observers) item.observer.disconnect();
        const finishedAt = Date.now();
        const indicators = Array.from(run.indicators.values()).map((indicator) => ({
          selector: indicator.selector,
          detectionMethod: indicator.detectionMethod,
          context: indicator.context,
          appearedAt: indicator.appearedAt,
          lastSeenAt: indicator.lastSeenAt
        }));
        if (typeof window.__lirRecordEvent !== "function") return;
        window.__lirRecordEvent({
          kind: "loading-observation",
          captureToken: token,
          detected: indicators.length > 0,
          waitType: "loading-indicator",
          selector: indicators[0] ? indicators[0].selector : null,
          detectionMethod: indicators[0] ? indicators[0].detectionMethod : null,
          context: indicators[0] ? indicators[0].context : { shadowPath: [] },
          startedAt: run.startedAt,
          appearedAt: run.firstAppearedAt ? new Date(run.firstAppearedAt).toISOString() : null,
          settledAt: outcome === "settled" ? new Date(finishedAt).toISOString() : null,
          durationMs: run.firstAppearedAt ? finishedAt - run.firstAppearedAt : 0,
          outcome,
          indicators,
          url: location.href,
          timestamp: new Date(finishedAt).toISOString()
        });
        if (loadingRuns.size === 0) {
          window.setTimeout(() => {
            loadingBaselineDirty = true;
          }, loadingConfig.quietPeriodMs);
        }
      };

      const scan = () => {
        const now = Date.now();
        observeRoots();
        const current = visibleLoadingCandidates();
        let active = 0;
        for (const [id, candidate] of current) {
          if (run.baseline.has(id)) continue;
          active += 1;
          const existing = run.indicators.get(id);
          if (existing) {
            existing.lastSeenAt = new Date(now).toISOString();
          } else {
            run.indicators.set(id, {
              selector: candidate.selector,
              detectionMethod: candidate.detectionMethod,
              context: candidate.context,
              appearedAt: new Date(now).toISOString(),
              lastSeenAt: new Date(now).toISOString()
            });
            run.firstAppearedAt = run.firstAppearedAt || now;
          }
        }

        if (run.firstAppearedAt && !run.reportedStart && typeof window.__lirRecordEvent === "function") {
          run.reportedStart = true;
          window.__lirRecordEvent({
            kind: "loading-observation-started",
            captureToken: token,
            appearedAt: new Date(run.firstAppearedAt).toISOString(),
            url: location.href,
            timestamp: new Date(now).toISOString()
          });
        }

        if (!run.firstAppearedAt) {
          if (now - run.started >= loadingConfig.appearanceTimeoutMs) finish("not-detected");
          return;
        }
        if (active === 0) {
          run.quietSince = run.quietSince || now;
          if (now - run.quietSince >= loadingConfig.quietPeriodMs) finish("settled");
        } else {
          run.quietSince = null;
        }
        if (now - run.firstAppearedAt >= loadingConfig.settleTimeoutMs) finish("timeout");
      };

      observeRoots();
      run.timer = window.setInterval(scan, 50);
      window.setTimeout(scan, 0);
    }

    function cancelLoadingObservation(token) {
      const run = loadingRuns.get(token);
      if (!run) return;
      loadingRuns.delete(token);
      window.clearInterval(run.timer);
      for (const item of run.observers) item.observer.disconnect();
    }

    window.__lirStartLoadingObservation = startLoadingObservation;
    window.__lirCancelLoadingObservation = cancelLoadingObservation;

    function refreshLoadingBaseline() {
      latestLoadingBaseline = new Set(visibleLoadingCandidates().keys());
      loadingBaselineDirty = false;
      for (const entry of shadowRoots()) {
        if (loadingBaselineObservers.some((item) => item.root === entry.root)) continue;
        const observer = new MutationObserver(() => { loadingBaselineDirty = true; });
        observer.observe(entry.root, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["class", "style", "hidden", "role", "aria-busy", "aria-live", "data-state", "data-loading"]
        });
        loadingBaselineObservers.push({ root: entry.root, observer });
      }
    }

    refreshLoadingBaseline();
    window.setInterval(() => {
      if (loadingRuns.size === 0 && loadingBaselineDirty) refreshLoadingBaseline();
    }, 250);

    function actualEventTarget(event) {
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      const target = path.find((node) => node && node.nodeType === Node.ELEMENT_NODE);
      return target || event.target;
    }

    function record(event) {
      const actualTarget = actualEventTarget(event);
      if (event.type === "keydown" && !isEditableTarget(actualTarget)) return;
      if (event.type === "keydown" && !recordedKeys.has(event.key)) return;
      const element = nearestActionElement(actualTarget);
      if (!element || typeof window.__lirRecordEvent !== "function") return;
      const isFileInput = element.tagName.toLowerCase() === "input" && element.type === "file";
      if (event.type === "change") {
        const pendingInput = inputTimers.get(element);
        if (pendingInput) {
          window.clearTimeout(pendingInput.timer);
          cancelLoadingObservation(pendingInput.captureToken);
          inputTimers.delete(element);
        }
      }
      const action = isFileInput && (event.type === "input" || event.type === "change") ? "upload" : event.type;
      const startsLoadingObservation = action !== "keydown" || event.key === "Enter";
      const captureToken = startsLoadingObservation ? newLoadingToken() : null;
      if (captureToken) startLoadingObservation(captureToken, true);
      const payload = {
        action,
        key: event.type === "keydown" ? event.key : null,
        captureToken,
        url: location.href,
        timestamp: new Date().toISOString(),
        metadata: metadataFor(element, event)
      };
      if (event.type === "input" && !isFileInput) {
        const existing = inputTimers.get(element);
        if (existing) {
          window.clearTimeout(existing.timer);
          cancelLoadingObservation(existing.captureToken);
        }
        const timer = window.setTimeout(() => {
          inputTimers.delete(element);
          window.__lirRecordEvent(payload);
        }, 150);
        inputTimers.set(element, { timer, captureToken });
        return;
      }
      window.setTimeout(() => window.__lirRecordEvent(payload), 0);
    }

    function recordHover(event) {
      const actualTarget = actualEventTarget(event);
      const element = nearestActionElement(actualTarget);
      if (!element || typeof window.__lirRecordEvent !== "function") return;
      const related = event.relatedTarget;
      if (related && element.contains && element.contains(related)) return;
      const metadata = metadataFor(element, event);
      const existing = hoverTimers.get(element);
      if (existing) window.clearTimeout(existing);
      hoverTimers.set(element, window.setTimeout(() => {
        hoverTimers.delete(element);
        window.__lirRecordEvent({
          action: "hover",
          key: null,
          url: location.href,
          timestamp: new Date().toISOString(),
          metadata
        });
      }, 300));
    }

    function cancelHover(event) {
      const element = nearestActionElement(actualEventTarget(event));
      if (!element) return;
      const timer = hoverTimers.get(element);
      if (timer) {
        window.clearTimeout(timer);
        hoverTimers.delete(element);
      }
    }

    function recordDragStart(event) {
      const element = nearestActionElement(actualEventTarget(event));
      if (!element) return;
      dragState = {
        metadata: metadataFor(element, event),
        url: location.href,
        timestamp: new Date().toISOString()
      };
    }

    function recordDrop(event) {
      if (!dragState || typeof window.__lirRecordEvent !== "function") return;
      const target = nearestActionElement(actualEventTarget(event));
      if (!target) return;
      const captureToken = newLoadingToken();
      startLoadingObservation(captureToken, true);
      const payload = {
        kind: "dragdrop",
        captureToken,
        url: location.href,
        timestamp: new Date().toISOString(),
        source: dragState,
        target: {
          metadata: metadataFor(target, event),
          url: location.href,
          timestamp: new Date().toISOString()
        }
      };
      dragState = null;
      window.setTimeout(() => window.__lirRecordEvent(payload), 0);
    }

    function clearDragState() {
      window.setTimeout(() => { dragState = null; }, 0);
    }

    for (const action of actions) {
      document.addEventListener(action, record, true);
    }
    document.addEventListener("mouseover", recordHover, true);
    document.addEventListener("mouseout", cancelHover, true);
    document.addEventListener("dragstart", recordDragStart, true);
    document.addEventListener("drop", recordDrop, true);
    document.addEventListener("dragend", clearDragState, true);
  })();`;
}

module.exports = { injectedRecorderSource };
