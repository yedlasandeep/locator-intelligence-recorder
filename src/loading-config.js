"use strict";

const fs = require("fs/promises");
const path = require("path");

const DEFAULT_LOADING_CONFIG = Object.freeze({
  includeDefaults: true,
  selectors: [],
  appearanceTimeoutMs: 10000,
  settleTimeoutMs: 30000,
  quietPeriodMs: 250
});

async function loadRecorderConfig(configPath) {
  if (!configPath) return { loading: { ...DEFAULT_LOADING_CONFIG } };
  const resolved = path.resolve(configPath);
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(resolved, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read recorder config ${resolved}: ${shortError(error)}`);
  }
  return normalizeRecorderConfig(parsed);
}

function normalizeRecorderConfig(config = {}) {
  if (!isPlainObject(config)) throw new Error("Recorder config must be a JSON object");
  const loading = config.loading == null ? {} : config.loading;
  if (!isPlainObject(loading)) throw new Error("config.loading must be a JSON object");

  const normalized = {
    includeDefaults: loading.includeDefaults == null
      ? DEFAULT_LOADING_CONFIG.includeDefaults
      : requireBoolean(loading.includeDefaults, "config.loading.includeDefaults"),
    selectors: loading.selectors == null
      ? []
      : requireSelectors(loading.selectors),
    appearanceTimeoutMs: requireDuration(
      loading.appearanceTimeoutMs ?? DEFAULT_LOADING_CONFIG.appearanceTimeoutMs,
      "config.loading.appearanceTimeoutMs"
    ),
    settleTimeoutMs: requireDuration(
      loading.settleTimeoutMs ?? DEFAULT_LOADING_CONFIG.settleTimeoutMs,
      "config.loading.settleTimeoutMs"
    ),
    quietPeriodMs: requireDuration(
      loading.quietPeriodMs ?? DEFAULT_LOADING_CONFIG.quietPeriodMs,
      "config.loading.quietPeriodMs"
    )
  };

  if (!normalized.includeDefaults && normalized.selectors.length === 0) {
    throw new Error("Loading detection needs includeDefaults=true or at least one custom selector");
  }
  if (normalized.quietPeriodMs > normalized.settleTimeoutMs) {
    throw new Error("config.loading.quietPeriodMs cannot exceed settleTimeoutMs");
  }
  return { loading: normalized };
}

function requireSelectors(value) {
  if (!Array.isArray(value)) throw new Error("config.loading.selectors must be an array of CSS selectors");
  return Array.from(new Set(value.map((selector, index) => {
    if (typeof selector !== "string" || !selector.trim()) {
      throw new Error(`config.loading.selectors[${index}] must be a non-empty string`);
    }
    const trimmed = selector.trim();
    validateCssSelector(trimmed, index);
    return trimmed;
  })));
}

function validateCssSelector(selector, index) {
  const stack = [];
  let quote = null;
  let escaped = false;
  const pairs = { ")": "(", "]": "[" };
  for (const character of selector) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === "\"") {
      quote = character;
      continue;
    }
    if (character === "[" || character === "(") stack.push(character);
    if (character === "]" || character === ")") {
      if (stack.pop() !== pairs[character]) invalidSelector(selector, index);
    }
  }
  if (quote || stack.length || /(^|,)\s*(,|$)/.test(selector) || /[{};]/.test(selector)) {
    invalidSelector(selector, index);
  }
}

function invalidSelector(selector, index) {
  throw new Error(`Invalid CSS selector at config.loading.selectors[${index}]: ${selector}`);
}

function requireDuration(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 300000) {
    throw new Error(`${name} must be an integer between 0 and 300000`);
  }
  return value;
}

function requireBoolean(value, name) {
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function shortError(error) {
  return String(error?.message || error).split("\n")[0].slice(0, 240);
}

module.exports = {
  DEFAULT_LOADING_CONFIG,
  loadRecorderConfig,
  normalizeRecorderConfig
};
