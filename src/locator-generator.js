"use strict";

const AUTOMATION_ATTRIBUTES = [
  "data-testid",
  "data-test",
  "data-qa",
  "data-cy",
  "automation-id"
];

const UNSTABLE_CLASS_PATTERNS = [
  /\bactive\b/i,
  /\bdisabled\b/i,
  /\berror\b/i,
  /\bfocus(ed)?\b/i,
  /\bhover\b/i,
  /\bng-/i,
  /\bcss-[a-z0-9]{4,}\b/i,
  /\bsc-[a-z0-9]{4,}\b/i,
  /\b_[a-z0-9]{5,}\b/i
];

function generateLocatorCandidates(metadata) {
  const candidates = [];
  const attrs = metadata.attributes || {};
  const tag = metadata.tag || "*";

  for (const attr of AUTOMATION_ATTRIBUTES) {
    if (attrs[attr]) {
      candidates.push(candidate("css", `[${attr}='${cssString(attrs[attr])}']`, 100, attr));
      candidates.push(candidate("xpath", `//*[@${attr}=${xpathLiteral(attrs[attr])}]`, 96, `${attr}-xpath`));
    }
  }

  if (metadata.id && isStableId(metadata.id)) {
    candidates.push(candidate("css", `#${cssIdent(metadata.id)}`, 90, "stable-id"));
    candidates.push(candidate("xpath", `//*[@id=${xpathLiteral(metadata.id)}]`, 88, "stable-id-xpath"));
  }

  if (metadata.name) {
    candidates.push(candidate("css", `${tag}[name='${cssString(metadata.name)}']`, 80, "name"));
    candidates.push(candidate("xpath", `//${tag}[@name=${xpathLiteral(metadata.name)}]`, 78, "name-xpath"));
  }

  if (metadata.ariaLabel) {
    candidates.push(candidate("css", `${tag}[aria-label='${cssString(metadata.ariaLabel)}']`, 74, "aria-label"));
    candidates.push(candidate("xpath", `//${tag}[@aria-label=${xpathLiteral(metadata.ariaLabel)}]`, 72, "aria-label-xpath"));
  }

  if (metadata.placeholder) {
    candidates.push(candidate("css", `${tag}[placeholder='${cssString(metadata.placeholder)}']`, 70, "placeholder"));
    candidates.push(candidate("xpath", `//${tag}[@placeholder=${xpathLiteral(metadata.placeholder)}]`, 68, "placeholder-xpath"));
  }

  if (metadata.type) {
    candidates.push(candidate("css", `${tag}[type='${cssString(metadata.type)}']`, 58, "type"));
    candidates.push(candidate("xpath", `//${tag}[@type=${xpathLiteral(metadata.type)}]`, 56, "type-xpath"));
  }

  if (metadata.labelText && metadata.id) {
    candidates.push(candidate("xpath", `//*[@id=${xpathLiteral(metadata.id)}]`, 66, "label-for-id"));
  }

  if (metadata.text && isUsableText(metadata.text)) {
    candidates.push(
      candidate("xpath", `//${tag}[normalize-space()=${xpathLiteral(normalizeText(metadata.text))}]`, 62, "visible-text")
    );
  }

  const stableClasses = (metadata.cssClasses || []).filter(isStableClass).slice(0, 3);
  if (stableClasses.length) {
    candidates.push(candidate("css", `${tag}.${stableClasses.map(cssIdent).join(".")}`, 48, "stable-css"));
  }

  if (metadata.relativeXPath) {
    candidates.push(candidate("xpath", metadata.relativeXPath, 30, "relative-xpath"));
  }

  return dedupeCandidates(candidates).sort((a, b) => b.score - a.score);
}

function buildLocatorMapItem(event, validationResults) {
  const valid = validationResults.filter((result) => result.valid);
  const preferredValid = valid.filter((result) => !isPositionalXPath(result));
  const selected = preferredValid;
  const primary = selected[0];
  const fallbacks = selected
    .slice(1)
    .filter((result) => !isPositionalXPath(result))
    .slice(0, 3)
    .map((result) => result.locator);
  const metadata = event.metadata || {};
  const context = {
    iframePath: event.iframePath || [],
    shadowPath: metadata.shadowPath || [],
    requiresJs: Boolean(primary && primary.requiresJs)
  };

  if (primary && primary.requiresJs) {
    context.reason = primary.jsReason || "normal click unavailable";
  }

  return {
    elementKey: event.elementKey,
    entityType: entityType(metadata),
    action: event.action,
    locators: {
      primary: primary ? primary.locator : null,
      fallbacks
    },
    context,
    fingerprint: buildFingerprint(metadata, context),
    confidence: confidenceScore(primary, selected, context),
    validation: validationResults.map(({ locator, strategy, valid, count, visible, enabled, score, reason }) => ({
      locator,
      strategy,
      valid,
      count,
      visible,
      enabled,
      score,
      reason
    }))
  };
}

function buildFingerprint(metadata, context) {
  return {
    tag: metadata.tag || null,
    type: metadata.type || null,
    role: metadata.role || null,
    text: normalizeText(metadata.text || "").slice(0, 160),
    ariaLabel: metadata.ariaLabel || null,
    labelText: metadata.labelText || null,
    placeholder: metadata.placeholder || null,
    id: metadata.id || null,
    name: metadata.name || null,
    attributes: metadata.attributes || {},
    cssClasses: (metadata.cssClasses || []).filter(isStableClass),
    parentContext: metadata.parentContext || null,
    containerContext: metadata.containerContext || null,
    iframePath: context.iframePath,
    shadowPath: context.shadowPath
  };
}

function isPositionalXPath(result) {
  const locator = result.locator || "";
  return (
    result.strategy === "relative-xpath" ||
    locator.startsWith("xpath://body/") ||
    locator.startsWith("xpath://html/")
  );
}

function makeElementKey(metadata, action, usedKeys) {
  const source =
    metadata.ariaLabel ||
    metadata.labelText ||
    metadata.placeholder ||
    metadata.text ||
    metadata.name ||
    metadata.id ||
    (metadata.type ? `${metadata.type}-${metadata.tag || "element"}` : null) ||
    `${action}-${metadata.tag || "element"}`;
  const clean = normalizeText(source)
    .replace(/[^a-zA-Z0-9]+(.)/g, (_, chr) => chr.toUpperCase())
    .replace(/^[^a-zA-Z]+/, "")
    .replace(/^([A-Z])/, (chr) => chr.toLowerCase());
  const base = clean || `${action}Element`;
  let key = base;
  let suffix = 2;
  while (usedKeys.has(key)) {
    key = `${base}${suffix}`;
    suffix += 1;
  }
  usedKeys.add(key);
  return key;
}

function candidate(type, selector, score, strategy) {
  return {
    type,
    selector,
    locator: `${type}:${selector}`,
    score,
    strategy
  };
}

function confidenceScore(primary, selected, context) {
  if (!primary || !primary.valid) return 0.1;
  let score = Math.min(0.98, primary.score / 100);
  if (selected.length > 1) score += 0.02;
  if (context.iframePath.length) score -= 0.04;
  if (context.shadowPath.length) score -= 0.04;
  if (context.requiresJs) score -= 0.08;
  return Number(Math.max(0.2, Math.min(0.98, score)).toFixed(2));
}

function dedupeCandidates(candidates) {
  const seen = new Set();
  return candidates.filter((item) => {
    const key = item.locator;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function entityType(metadata) {
  if (metadata.role) return metadata.role;
  if (metadata.type && metadata.tag === "input") return metadata.type;
  return metadata.tag || "element";
}

function isStableClass(className) {
  return className && !UNSTABLE_CLASS_PATTERNS.some((pattern) => pattern.test(className));
}

function isStableId(id) {
  return id && !/[0-9a-f]{8,}/i.test(id) && !/\d{5,}/.test(id);
}

function isUsableText(text) {
  const normalized = normalizeText(text);
  return normalized.length > 0 && normalized.length <= 80;
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function cssIdent(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
}

function cssString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function xpathLiteral(value) {
  const text = String(value);
  if (!text.includes("'")) return `'${text}'`;
  if (!text.includes('"')) return `"${text}"`;
  return `concat('${text.split("'").join("', \"'\", '")}')`;
}

module.exports = {
  AUTOMATION_ATTRIBUTES,
  buildLocatorMapItem,
  generateLocatorCandidates,
  makeElementKey,
  normalizeText
};
