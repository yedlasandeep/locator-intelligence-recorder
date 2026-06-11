"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  buildLocatorMapItem,
  generateLocatorCandidates,
  makeElementKey
} = require("../src/locator-generator");

test("automation attributes outrank id and text", () => {
  const candidates = generateLocatorCandidates({
    tag: "button",
    text: "Login",
    id: "loginBtn",
    attributes: { "data-testid": "login-button" },
    cssClasses: ["btn", "primary"]
  });

  assert.equal(candidates[0].locator, "css:[data-testid='login-button']");
  assert.equal(candidates[1].locator, "xpath://*[@data-testid='login-button']");
  assert.ok(candidates.some((item) => item.locator === "css:#loginBtn"));
  assert.ok(candidates.some((item) => item.locator === "xpath://button[normalize-space()='Login']"));
});

test("unstable ids and generated classes are downgraded or skipped", () => {
  const candidates = generateLocatorCandidates({
    tag: "input",
    id: "field-123456789",
    name: "email",
    cssClasses: ["css-a1b2c3d4", "form-control"]
  });

  assert.equal(candidates[0].locator, "css:input[name='email']");
  assert.ok(candidates.some((item) => item.locator === "css:input.form-control"));
  assert.ok(!candidates.some((item) => item.locator === "css:#field-123456789"));
});

test("input type is available as a semantic fallback", () => {
  const candidates = generateLocatorCandidates({
    tag: "input",
    type: "file",
    cssClasses: []
  });

  assert.equal(candidates[0].locator, "css:input[type='file']");
  assert.equal(candidates[0].strategy, "type");
});

test("element keys are readable and deduped", () => {
  const used = new Set();
  assert.equal(makeElementKey({ ariaLabel: "Sign in" }, "click", used), "signIn");
  assert.equal(makeElementKey({ ariaLabel: "Sign in" }, "click", used), "signIn2");
});

test("anonymous inputs use their type in element keys", () => {
  const used = new Set();
  assert.equal(makeElementKey({ tag: "input", type: "text" }, "click", used), "textInput");
  assert.equal(makeElementKey({ tag: "input", type: "file" }, "click", used), "fileInput");
  assert.equal(makeElementKey({ tag: "input", type: "checkbox" }, "click", used), "checkboxInput");
});

test("locator map item selects validated primary and fallbacks", () => {
  const item = buildLocatorMapItem(
    {
      elementKey: "loginButton",
      action: "click",
      iframePath: [],
      metadata: { tag: "button", role: "button", shadowPath: [] }
    },
    [
      {
        locator: "css:[data-testid='login-button']",
        strategy: "data-testid",
        valid: true,
        count: 1,
        visible: true,
        enabled: true,
        score: 100
      },
      {
        locator: "css:#loginBtn",
        strategy: "stable-id",
        valid: true,
        count: 1,
        visible: true,
        enabled: true,
        score: 90
      }
    ]
  );

  assert.equal(item.locators.primary, "css:[data-testid='login-button']");
  assert.deepEqual(item.locators.fallbacks, ["css:#loginBtn"]);
  assert.equal(item.context.requiresJs, false);
  assert.equal(item.confidence, 0.98);
});

test("positional xpath is not exported as fallback when better locators exist", () => {
  const item = buildLocatorMapItem(
    {
      elementKey: "enterName",
      action: "click",
      iframePath: [],
      metadata: { tag: "input", type: "text", shadowPath: [] }
    },
    [
      {
        locator: "css:#name",
        strategy: "stable-id",
        valid: true,
        count: 1,
        visible: true,
        enabled: true,
        score: 90
      },
      {
        locator: "css:input[placeholder='Enter Name']",
        strategy: "placeholder",
        valid: true,
        count: 1,
        visible: true,
        enabled: true,
        score: 70
      },
      {
        locator: "xpath://body/div[4]/div[2]/input",
        strategy: "relative-xpath",
        valid: true,
        count: 1,
        visible: true,
        enabled: true,
        score: 30
      }
    ]
  );

  assert.equal(item.locators.primary, "css:#name");
  assert.deepEqual(item.locators.fallbacks, ["css:input[placeholder='Enter Name']"]);
  assert.ok(item.validation.some((result) => result.locator === "xpath://body/div[4]/div[2]/input"));
});

test("positional xpath is kept diagnostic-only when it is the only valid match", () => {
  const item = buildLocatorMapItem(
    {
      elementKey: "container",
      action: "click",
      iframePath: [],
      metadata: { tag: "div", shadowPath: [] }
    },
    [
      {
        locator: "css:div.widget-content",
        strategy: "stable-css",
        valid: false,
        count: 21,
        visible: false,
        enabled: false,
        score: 48
      },
      {
        locator: "xpath://body/div[4]/div[2]/div",
        strategy: "relative-xpath",
        valid: true,
        count: 1,
        visible: true,
        enabled: true,
        score: 30
      }
    ]
  );

  assert.equal(item.locators.primary, null);
  assert.deepEqual(item.locators.fallbacks, []);
  assert.equal(item.confidence, 0.1);
});
