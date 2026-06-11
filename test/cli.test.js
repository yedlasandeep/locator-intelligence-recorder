"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { parseArgs } = require("../src/cli");

test("legacy CLI syntax remains recording mode", () => {
  const options = parseArgs(["--url", "https://example.com", "--out", "out.json"]);
  assert.equal(options.command, "record");
  assert.equal(options.url, "https://example.com");
  assert.equal(options.out, "out.json");
  assert.equal(options.headless, false);
});

test("explicit validate mode parses report options", () => {
  const options = parseArgs([
    "validate",
    "--input", "recording.json",
    "--report", "health.json",
    "--render-wait", "500"
  ]);
  assert.equal(options.command, "validate");
  assert.equal(options.input, "recording.json");
  assert.equal(options.report, "health.json");
  assert.equal(options.renderWait, 500);
  assert.equal(options.headless, true);
});

test("manual auth validation is headed and has no persistence options", () => {
  const options = parseArgs(["validate", "--input", "recording.json", "--manual-auth"]);
  assert.equal(options.manualAuth, true);
  assert.equal(options.headless, false);
  assert.equal("authState" in options, false);
  assert.equal("saveAuth" in options, false);
});

test("guided validation is headed", () => {
  const options = parseArgs(["validate", "--input", "recording.json", "--guided"]);
  assert.equal(options.guided, true);
  assert.equal(options.headless, false);
});

test("recording parses a JSON configuration path", () => {
  const options = parseArgs(["record", "--url", "https://example.com", "--config", "recorder.json"]);
  assert.equal(options.config, "recorder.json");
});

test("removed authentication-state flags are rejected", () => {
  assert.throws(
    () => parseArgs(["validate", "--input", "recording.json", "--auth-state", "auth.json"]),
    /Unknown argument/
  );
  assert.throws(
    () => parseArgs(["record", "--url", "https://example.com", "--save-auth", "auth.json"]),
    /Unknown argument/
  );
});
