"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const {
  attachRecorderToContext,
  buildJourneyRecording,
  buildLocatorMap
} = require("../src/recorder");
const { loadPlaywright } = require("../src/playwright-loader");

test("records browser interactions and exports validated locator intelligence", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const session = await attachRecorderToContext(context, { startUrl: "sample" });
  const page = await context.newPage();
  await session.setupPage(page);

  const fixtureUrl = pathToFileURL(path.join(__dirname, "fixtures", "sample-page.html")).href;
  await page.goto(fixtureUrl);
  await page.click("[data-testid='login-button']");
  await page.waitForTimeout(250);
  await page.click("[data-qa='email-input']");
  await page.keyboard.type("sande@example.com");
  await page.waitForTimeout(1000);

  const recording = await buildJourneyRecording(session);
  const serialized = JSON.stringify(recording);
  assert.equal(recording.version, "0.4.0");
  assert.doesNotMatch(serialized, /sande@example\.com/);
  assert.ok(recording.journey.filter((event) => event.type === "action").length >= 2);
  assert.ok(recording.locatorMap.length >= 2);
  assert.equal(recording.locatorMap[0].locators.primary, "css:[data-testid='login-button']");
  assert.ok(recording.locatorMap.some((item) => item.locators.primary === "css:[data-qa='email-input']"));
  assert.equal(recording.locatorMap[0].validation[0].valid, true);
});

test("records navigation, popup, dialog, modal context, and spinner waits", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const startUrl = pathToFileURL(path.join(__dirname, "fixtures", "journey-start.html")).href;
  const session = await attachRecorderToContext(context, { startUrl });
  const page = await context.newPage();
  await session.setupPage(page);

  await page.goto(startUrl);
  await page.click("[data-testid='username-input']");
  await page.keyboard.type("sande");
  const dialogPromise = page.waitForEvent("dialog");
  const alertPromise = page.evaluate(() => window.alert("Saved successfully"));
  await dialogPromise;
  await alertPromise;
  await waitForCondition(
    () => session.journey.some((event) => event.type === "dialog" && event.message === "Saved successfully"),
    "dialog event was not recorded"
  );
  await page.click("[data-testid='modal-button']");
  await page.click("[data-testid='modal-confirm']");
  await waitForCondition(
    () => session.rawEvents.some((event) => event.metadata.modalContext),
    "modal action was not recorded"
  );
  await page.click("[data-testid='spinner-button']");
  await page.locator(".spinner").waitFor({ state: "hidden" });
  await page.waitForTimeout(500);
  await page.hover("[data-testid='hover-target']");
  await waitForCondition(
    () => session.rawEvents.some((event) => event.action === "hover"),
    "hover action was not recorded"
  );
  await page.locator("[data-testid='drag-source']").dragTo(page.locator("[data-testid='drop-target']"));
  await waitForCondition(
    () => session.journey.some((event) => event.action === "dragdrop"),
    "drag/drop action was not recorded"
  );
  const popupPromise = context.waitForEvent("page");
  await page.click("[data-testid='popup-link']");
  const popup = await popupPromise;
  await popup.waitForLoadState("domcontentloaded");
  await popup.click("[data-testid='popup-action']");
  await page.click("[data-testid='dashboard-link']");
  await page.waitForURL(/journey-dashboard/);
  await page.click("[data-testid='dashboard-action']");
  await page.waitForTimeout(1000);

  const recording = await buildJourneyRecording(session);
  const serialized = JSON.stringify(recording);
  assert.ok(recording.pages.length >= 2);
  assert.ok(recording.journey.some((event) => event.type === "dialog" && event.message === "Saved successfully"));
  assert.ok(recording.journey.some((event) => event.type === "popup"));
  assert.ok(recording.journey.some((event) => event.type === "navigation" && event.toUrl.includes("journey-dashboard")));
  assert.ok(recording.journey.some((event) => event.type === "wait" && event.waitType === "loading-indicator"));
  assert.ok(recording.journey.some((event) => event.type === "action" && event.modalContext));
  assert.ok(recording.journey.some((event) => event.action === "hover"));
  assert.ok(recording.journey.some((event) =>
    event.action === "dragdrop" && event.sourceLocatorRef && event.targetLocatorRef
  ));
  assert.ok(recording.locatorMap.some((item) => item.locators.primary === "css:[data-testid='drag-source']"));
  assert.ok(recording.locatorMap.some((item) => item.locators.primary === "css:[data-testid='drop-target']"));
  assert.ok(recording.locatorMap.some((item) => item.pageId && item.url.includes("journey-start")));
  assert.ok(recording.locatorMap.some((item) => item.url.includes("journey-dashboard")));
});

test("legacy buildLocatorMap remains available for direct locator-only tests", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const fixtureUrl = pathToFileURL(path.join(__dirname, "fixtures", "sample-page.html")).href;
  await page.goto(fixtureUrl);

  const legacy = await buildLocatorMap(page, [
    {
      action: "click",
      frameUrl: page.mainFrame().url(),
      iframePath: [],
      metadata: {
        tag: "button",
        text: "Login",
        attributes: { "data-testid": "login-button" },
        cssClasses: []
      }
    }
  ]);
  assert.equal(legacy.version, "0.1.0");
  assert.equal(legacy.items[0].locators.primary, "css:[data-testid='login-button']");
});

test("records inner Shadow DOM text and file inputs separately", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const startUrl = pathToFileURL(path.join(__dirname, "fixtures", "shadow-page.html")).href;
  const session = await attachRecorderToContext(context, { startUrl });
  const page = await context.newPage();
  await session.setupPage(page);
  await page.goto(startUrl);

  await page.locator("#shadow_host").locator("input[type='text']").fill("inside shadow root");
  await page.locator("#shadow_host").locator("input[type='file']").setInputFiles({
    name: "sample.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("sample")
  });
  await page.waitForTimeout(1000);

  const recording = await buildJourneyRecording(session);
  const serialized = JSON.stringify(recording);
  const shadowItems = recording.locatorMap.filter((item) => item.context.shadowPath.length > 0);
  assert.equal(shadowItems.length, 2);
  assert.ok(shadowItems.every((item) => item.context.shadowPath[0] === "css:#shadow_host"));
  assert.ok(shadowItems.some((item) => item.locators.primary === "css:input[type='text']"));
  assert.ok(shadowItems.some((item) => item.locators.primary === "css:input[type='file']"));
  assert.ok(shadowItems.some((item) => item.elementKey === "textInput"));
  assert.ok(shadowItems.some((item) => item.elementKey === "fileInput"));
  assert.ok(recording.journey.some((event) => event.action === "upload"));
  assert.ok(!recording.journey.some((event) => event.elementKey === "shadowHost"));
  assert.doesNotMatch(serialized, /sample\.txt|sample/);
});

test("records transition-based loading intelligence across DOM contexts", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const startUrl = pathToFileURL(path.join(__dirname, "fixtures", "loading-page.html")).href;
  const session = await attachRecorderToContext(context, {
    startUrl,
    config: fastLoadingConfig([".company-busy"])
  });
  const page = await context.newPage();
  await session.setupPage(page);
  await page.goto(startUrl);

  const waits = [];
  waits.push(await clickAndWait(session, page, "semantic-action"));
  waits.push(await clickAndWait(session, page, "overlay-action"));
  waits.push(await clickAndWait(session, page, "custom-action"));
  waits.push(await clickAndWait(session, page, "skeleton-action"));
  waits.push(await clickAndWait(session, page, "sequential-action"));
  waits.push(await clickAndWait(session, page, "shadow-action"));

  const frame = page.frameLocator("iframe[title='loading-frame']");
  const beforeFrame = loadingWaits(session).length;
  await frame.locator("[data-testid='frame-action']").click();
  await waitForCondition(() => loadingWaits(session).length > beforeFrame, "frame loader was not recorded");
  waits.push(loadingWaits(session).at(-1));

  const nestedFrame = frame.frameLocator("iframe[title='nested-loading-frame']");
  const beforeNestedFrame = loadingWaits(session).length;
  await nestedFrame.locator("[data-testid='nested-frame-action']").click();
  await waitForCondition(() => loadingWaits(session).length > beforeNestedFrame, "nested frame loader was not recorded");
  waits.push(loadingWaits(session).at(-1));

  const serialized = JSON.stringify(await buildJourneyRecording(session));
  assert.ok(waits.every((wait) => wait.triggerEventId && wait.outcome === "settled"));
  assert.ok(waits.some((wait) => wait.detectionMethod === "semantic"));
  assert.ok(waits.some((wait) => wait.detectionMethod === "blocking-overlay"));
  assert.ok(waits.some((wait) => wait.detectionMethod === "custom-selector"));
  assert.ok(waits.some((wait) => wait.detectionMethod === "skeleton" || wait.detectionMethod === "animated-skeleton"));
  assert.ok(waits.some((wait) => wait.indicators.length >= 2));
  assert.ok(waits.some((wait) => wait.indicators.some((indicator) =>
    indicator.context.shadowPath.includes("css:#shadow-host")
  )));
  assert.ok(waits.some((wait) => wait.indicators.some((indicator) => indicator.context.iframePath.length > 0)));
  assert.ok(waits.some((wait) => wait.indicators.some((indicator) => indicator.context.iframePath.length === 2)));
  assert.doesNotMatch(serialized, /requestHeaders|requestBody|responseBody|cookies|storageState/);
});

test("records loading indicators inside a cross-origin iframe", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const frameServer = http.createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><button data-testid="cross-action">Load</button>
      <div role="progressbar" hidden>Loading</div><script>
      document.querySelector('button').onclick=()=>{const l=document.querySelector('[role=progressbar]');l.hidden=false;setTimeout(()=>l.hidden=true,140)};
      </script>`);
  });
  await new Promise((resolve) => frameServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => frameServer.close(resolve)));
  const frameUrl = `http://127.0.0.1:${frameServer.address().port}/frame`;

  const mainServer = http.createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><iframe title="cross-origin-loader" src="${frameUrl}"></iframe>`);
  });
  await new Promise((resolve) => mainServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mainServer.close(resolve)));
  const startUrl = `http://127.0.0.1:${mainServer.address().port}/main`;

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const session = await attachRecorderToContext(context, { startUrl, config: fastLoadingConfig() });
  const page = await context.newPage();
  await session.setupPage(page);
  await page.goto(startUrl);
  const wait = await performAndWait(session, () => page
    .frameLocator("iframe[title='cross-origin-loader']")
    .locator("[data-testid='cross-action']")
    .click());

  assert.equal(wait.outcome, "settled");
  assert.deepEqual(wait.context.iframePath, ["css:iframe[title='cross-origin-loader']"]);
  assert.equal(wait.detectionMethod, "semantic");
});

test("loading intelligence supports input, select, upload, Enter, drag/drop, and timeout", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const startUrl = pathToFileURL(path.join(__dirname, "fixtures", "loading-page.html")).href;
  const session = await attachRecorderToContext(context, { startUrl, config: fastLoadingConfig() });
  const page = await context.newPage();
  await session.setupPage(page);
  await page.goto(startUrl);

  await performAndWait(session, () => page.locator("[data-testid='typeahead-input']").fill("private value"));
  await performAndWait(session, () => page.locator("[data-testid='loading-select']").selectOption("Two"));
  await performAndWait(session, () => page.locator("[data-testid='loading-file']").setInputFiles({
    name: "secret-file.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("private file contents")
  }));
  await page.locator("[data-testid='enter-input']").focus();
  await performAndWait(session, () => page.keyboard.press("Enter"));
  await performAndWait(session, () => page.locator("[data-testid='loading-drag-source']")
    .dragTo(page.locator("[data-testid='loading-drop-target']")));
  const timeoutWait = await clickAndWait(session, page, "persistent-action", 3000);

  await page.click("[data-testid='no-loader-action']");
  await page.waitForTimeout(500);
  const recording = await buildJourneyRecording(session);
  const serialized = JSON.stringify(recording);
  assert.equal(timeoutWait.outcome, "timeout");
  assert.equal(timeoutWait.settledAt, null);
  assert.ok(recording.journey.some((event) => event.action === "upload"));
  assert.ok(recording.journey.some((event) => event.action === "dragdrop"));
  assert.ok(!loadingWaits(session).some((wait) => wait.selector === "css:[data-testid='preexisting-progress']"));
  assert.ok(!loadingWaits(session).some((wait) => wait.selector === "css:[data-testid='decorative-animation']"));
  assert.doesNotMatch(serialized, /private value|secret-file\.txt|private file contents/);
});

function fastLoadingConfig(selectors = []) {
  return {
    loading: {
      includeDefaults: true,
      selectors,
      appearanceTimeoutMs: 400,
      settleTimeoutMs: 600,
      quietPeriodMs: 50
    }
  };
}

function loadingWaits(session) {
  return session.journey.filter((event) => event.type === "wait" && event.waitType === "loading-indicator");
}

async function clickAndWait(session, page, testId, timeout = 2000) {
  return performAndWait(session, () => page.click(`[data-testid='${testId}']`), timeout);
}

async function performAndWait(session, action, timeout = 2000) {
  const priorActionIds = new Set(session.journey.filter((event) => event.type === "action").map((event) => event.id));
  await action();
  await waitForCondition(
    () => session.journey.some((event) => event.type === "action" && !priorActionIds.has(event.id)),
    "triggering action was not recorded",
    timeout
  );
  const newActionIds = new Set(session.journey
    .filter((event) => event.type === "action" && !priorActionIds.has(event.id))
    .map((event) => event.id));
  await waitForCondition(
    () => loadingWaits(session).some((wait) => newActionIds.has(wait.triggerEventId)),
    "loading wait was not recorded",
    timeout
  );
  return loadingWaits(session).findLast((wait) => newActionIds.has(wait.triggerEventId));
}

async function waitForCondition(predicate, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(message);
}
