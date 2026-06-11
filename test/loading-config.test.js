"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { normalizeRecorderConfig } = require("../src/loading-config");

test("loading config applies secure production defaults", () => {
  assert.deepEqual(normalizeRecorderConfig({}).loading, {
    includeDefaults: true,
    selectors: [],
    appearanceTimeoutMs: 10000,
    settleTimeoutMs: 30000,
    quietPeriodMs: 250
  });
});

test("loading config accepts custom selectors and timing", () => {
  assert.deepEqual(normalizeRecorderConfig({
    loading: {
      includeDefaults: false,
      selectors: [".company-spinner", "[data-loading-overlay]"],
      appearanceTimeoutMs: 500,
      settleTimeoutMs: 2000,
      quietPeriodMs: 100
    }
  }).loading.selectors, [".company-spinner", "[data-loading-overlay]"]);
});

test("loading config rejects invalid types and selectors", () => {
  assert.throws(() => normalizeRecorderConfig({ loading: [] }), /must be a JSON object/);
  assert.throws(() => normalizeRecorderConfig({ loading: { selectors: "div" } }), /must be an array/);
  assert.throws(() => normalizeRecorderConfig({ loading: { selectors: ["div["] } }), /Invalid CSS selector/);
  assert.throws(() => normalizeRecorderConfig({
    loading: { includeDefaults: false, selectors: [] }
  }), /needs includeDefaults=true/);
});
