"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const {
  collectCandidates,
  compareFingerprints,
  hasBlockingFailures,
  validateRecording
} = require("../src/validator");
const { loadPlaywright } = require("../src/playwright-loader");

test("collectCandidates excludes positional XPath", () => {
  const candidates = collectCandidates({
    locators: {
      primary: "css:#save",
      fallbacks: ["xpath://button[@id='save']", "xpath://body/div[1]/button"]
    },
    validation: []
  });
  assert.deepEqual(candidates.map((candidate) => candidate.locator), [
    "css:#save",
    "xpath://button[@id='save']"
  ]);
});

test("collectCandidates tolerates null primary locators", () => {
  const candidates = collectCandidates({
    locators: {
      primary: null,
      fallbacks: ["css:.fallback"]
    },
    validation: [
      { locator: null, strategy: "css", score: 80 },
      { locator: "xpath://a[normalize-space()='Edit']", strategy: "visible-text", score: 62 }
    ]
  });
  assert.deepEqual(new Set(candidates.map((candidate) => candidate.locator)), new Set([
    "css:.fallback",
    "xpath://a[normalize-space()='Edit']"
  ]));
});

test("fingerprint comparison weights semantic identity", () => {
  const similarity = compareFingerprints(
    { tag: "button", text: "Save", ariaLabel: "Save record" },
    { tag: "button", text: "Save", ariaLabel: "Save record" }
  );
  assert.equal(similarity, 1);
  assert.ok(compareFingerprints(
    { tag: "button", text: "Save", ariaLabel: "Save record" },
    { tag: "a", text: "Delete", ariaLabel: "Delete record" }
  ) < 0.3);
});

test("validates durable, ambiguous, broken, and legacy locators", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const url = pathToFileURL(path.join(__dirname, "fixtures", "validator-page.html")).href;
  const recording = {
    version: "0.3.0",
    locatorMap: [
      item("stable", url, "css:[data-testid='stable-button']", {
        tag: "button",
        text: "Save",
        id: "stableButton",
        attributes: { "data-testid": "stable-button" }
      }),
      item("duplicate", url, "css:.duplicate", { tag: "button", text: "Duplicate" }),
      item("missing", url, "css:#missing", { tag: "button", text: "Missing" }),
      {
        elementKey: "legacy",
        entityType: "button",
        url,
        context: { iframePath: [], shadowPath: [] },
        locators: { primary: "css:#stableButton", fallbacks: [] },
        validation: []
      }
    ]
  };

  const input = path.join(os.tmpdir(), `validator-recording-${process.pid}.json`);
  await fs.promises.writeFile(input, JSON.stringify(recording), "utf8");
  t.after(() => fs.promises.rm(input, { force: true }));

  const report = await validateRecording({ input, browser: "chromium", headless: true, renderWait: 0 });
  assert.equal(report.results.find((result) => result.elementKey === "stable").status, "durable");
  assert.equal(report.results.find((result) => result.elementKey === "duplicate").status, "ambiguous");
  assert.equal(report.results.find((result) => result.elementKey === "missing").status, "broken");
  assert.equal(report.results.find((result) => result.elementKey === "legacy").status, "acceptable");
  assert.equal(hasBlockingFailures(report), true);
});

test("manual authentication is reused in memory across protected URLs", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const server = http.createServer((request, response) => {
    const authenticated = /session=temporary-secret/.test(request.headers.cookie || "");
    if (request.url === "/login") {
      response.end("<html><body><h1>Login</h1></body></html>");
      return;
    }
    if (!authenticated) {
      response.writeHead(302, { Location: "/login" });
      response.end();
      return;
    }
    const id = request.url === "/page-two" ? "second" : "first";
    response.end(`<html><body><button id="${id}" data-testid="${id}-button">${id}</button></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const recording = {
    version: "0.3.0",
    startUrl: `${origin}/login`,
    locatorMap: [
      item("first", `${origin}/page-one`, "css:[data-testid='first-button']", { tag: "button", text: "first" }),
      item("second", `${origin}/page-two`, "css:[data-testid='second-button']", { tag: "button", text: "second" })
    ]
  };
  const input = path.join(os.tmpdir(), `manual-auth-recording-${process.pid}.json`);
  const reportPath = path.join(os.tmpdir(), `manual-auth-report-${process.pid}.json`);
  await fs.promises.writeFile(input, JSON.stringify(recording), "utf8");
  t.after(() => Promise.all([
    fs.promises.rm(input, { force: true }),
    fs.promises.rm(reportPath, { force: true })
  ]));

  let checkpoints = 0;
  const report = await validateRecording({
    input,
    report: reportPath,
    browser: "chromium",
    headless: false,
    manualAuth: true,
    renderWait: 0,
    manualAuthReady: async (page) => {
      checkpoints += 1;
      await page.context().addCookies([{
        name: "session",
        value: "temporary-secret",
        url: origin
      }]);
    }
  });

  assert.equal(checkpoints, 1);
  assert.equal(report.authentication.mode, "manual-in-memory");
  assert.equal(report.authentication.persisted, false);
  assert.ok(report.results.every((result) => result.status === "durable"));
  const serialized = await fs.promises.readFile(reportPath, "utf8");
  assert.doesNotMatch(serialized, /temporary-secret|cookies|storageState/);
});

test("manual authentication marks login redirects unvalidated", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const server = http.createServer((request, response) => {
    if (request.url === "/login") response.end("<html><body>Login</body></html>");
    else {
      response.writeHead(302, { Location: "/login" });
      response.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const input = path.join(os.tmpdir(), `expired-auth-recording-${process.pid}.json`);
  await fs.promises.writeFile(input, JSON.stringify({
    version: "0.3.0",
    startUrl: `${origin}/login`,
    locatorMap: [item("protected", `${origin}/protected`, "css:#protected", { tag: "button", text: "Protected" })]
  }), "utf8");
  t.after(() => fs.promises.rm(input, { force: true }));

  const report = await validateRecording({
    input,
    browser: "chromium",
    headless: false,
    manualAuth: true,
    renderWait: 0,
    manualAuthReady: async () => {}
  });
  assert.equal(report.results[0].status, "unvalidated");
  assert.deepEqual(report.results[0].reasons, ["authentication/session unavailable"]);
  assert.equal(hasBlockingFailures(report), false);
});

test("manual authentication rejects headless and non-interactive use", async () => {
  const input = path.join(os.tmpdir(), `manual-auth-invalid-${process.pid}.json`);
  await fs.promises.writeFile(input, JSON.stringify({ version: "0.3.0", locatorMap: [] }), "utf8");
  try {
    await assert.rejects(
      validateRecording({ input, browser: "chromium", manualAuth: true, headless: true }),
      /headed browser/
    );
    if (!process.stdin.isTTY) {
      await assert.rejects(
        validateRecording({ input, browser: "chromium", manualAuth: true, headless: false }),
        /interactive terminal/
      );
    }
  } finally {
    await fs.promises.rm(input, { force: true });
  }
});

test("guided validation checkpoints same-URL states without reload", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const url = pathToFileURL(path.join(__dirname, "fixtures", "validator-page.html")).href;
  const recording = {
    version: "0.3.0",
    startUrl: `${url}?session=do-not-report#state`,
    locatorMap: [
      item("stable", url, "css:[data-testid='stable-button']", { tag: "button", text: "Save" }),
      item("stateTwo", url, "css:#state-two", { tag: "button", text: "State Two" }),
      item("neverSeen", url, "css:#never-seen", { tag: "button", text: "Never Seen" })
    ]
  };
  const input = path.join(os.tmpdir(), `guided-recording-${process.pid}.json`);
  const reportPath = path.join(os.tmpdir(), `guided-report-${process.pid}.json`);
  await fs.promises.writeFile(input, JSON.stringify(recording), "utf8");
  t.after(() => Promise.all([
    fs.promises.rm(input, { force: true }),
    fs.promises.rm(reportPath, { force: true })
  ]));

  let navigations = 0;
  const report = await validateRecording({
    input,
    report: reportPath,
    browser: "chromium",
    headless: false,
    guided: true,
    renderWait: 0,
    guidedController: async ({ page, checkpoint }) => {
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) navigations += 1;
      });
      await checkpoint(page);
      await page.evaluate(() => {
        const button = document.createElement("button");
        button.id = "state-two";
        button.textContent = "State Two";
        document.body.appendChild(button);
      });
      await checkpoint(page);
    }
  });

  assert.equal(navigations, 0);
  assert.equal(report.authentication.mode, "guided-manual-in-memory");
  assert.deepEqual(report.validation, {
    mode: "guided-checkpoints",
    automaticNavigation: false,
    automaticReload: false
  });
  assert.equal(report.checkpoints.length, 2);
  assert.ok(report.checkpoints.every((checkpoint) => !/[?#]/.test(checkpoint.url)));
  assert.equal(report.results.find((result) => result.elementKey === "stable").status, "durable");
  assert.equal(report.results.find((result) => result.elementKey === "stateTwo").status, "acceptable");
  assert.equal(report.results.find((result) => result.elementKey === "neverSeen").status, "unvalidated");
  assert.equal(report.summary.broken, 0);
  const serialized = await fs.promises.readFile(reportPath, "utf8");
  assert.doesNotMatch(serialized, /do-not-report|storageState|cookies|tokens/);
});

test("guided validation records ambiguity only when an element is encountered", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const url = pathToFileURL(path.join(__dirname, "fixtures", "validator-page.html")).href;
  const input = path.join(os.tmpdir(), `guided-ambiguous-${process.pid}.json`);
  await fs.promises.writeFile(input, JSON.stringify({
    version: "0.3.0",
    startUrl: url,
    locatorMap: [item("duplicate", url, "css:.duplicate", { tag: "button", text: "Duplicate" })]
  }), "utf8");
  t.after(() => fs.promises.rm(input, { force: true }));

  const report = await validateRecording({
    input,
    browser: "chromium",
    headless: false,
    guided: true,
    renderWait: 0,
    guidedController: async ({ page, checkpoint }) => checkpoint(page)
  });
  assert.equal(report.results[0].status, "ambiguous");
  assert.equal(hasBlockingFailures(report), true);
});

test("guided validation inspects the focused popup only", async (t) => {
  const { chromium } = loadPlaywright();
  if (!fs.existsSync(chromium.executablePath())) {
    t.skip(`Chromium is not installed at ${chromium.executablePath()}`);
    return;
  }

  const server = http.createServer((request, response) => {
    const popup = request.url === "/popup";
    response.end(`<html><body><button id="${popup ? "popup" : "main"}">${popup ? "Popup" : "Main"}</button></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const input = path.join(os.tmpdir(), `guided-popup-${process.pid}.json`);
  await fs.promises.writeFile(input, JSON.stringify({
    version: "0.3.0",
    startUrl: `${origin}/main`,
    locatorMap: [
      item("main", `${origin}/main`, "css:#main", { tag: "button", text: "Main" }),
      item("popup", `${origin}/popup`, "css:#popup", { tag: "button", text: "Popup" })
    ]
  }), "utf8");
  t.after(() => fs.promises.rm(input, { force: true }));

  const report = await validateRecording({
    input,
    browser: "chromium",
    headless: false,
    guided: true,
    renderWait: 0,
    guidedController: async ({ context, checkpoint }) => {
      const popup = await context.newPage();
      await popup.goto(`${origin}/popup`);
      await popup.bringToFront();
      await checkpoint();
    }
  });

  assert.equal(report.checkpoints[0].url, `${origin}/popup`);
  assert.equal(report.results.find((result) => result.elementKey === "popup").status, "acceptable");
  assert.equal(report.results.find((result) => result.elementKey === "main").status, "unvalidated");
});

test("guided validation rejects headless and non-interactive use", async () => {
  const input = path.join(os.tmpdir(), `guided-invalid-${process.pid}.json`);
  await fs.promises.writeFile(input, JSON.stringify({ version: "0.3.0", locatorMap: [] }), "utf8");
  try {
    await assert.rejects(
      validateRecording({ input, browser: "chromium", guided: true, headless: true }),
      /headed browser/
    );
    if (!process.stdin.isTTY) {
      await assert.rejects(
        validateRecording({ input, browser: "chromium", guided: true, headless: false }),
        /interactive terminal/
      );
    }
  } finally {
    await fs.promises.rm(input, { force: true });
  }
});

function item(elementKey, url, primary, fingerprint) {
  return {
    elementKey,
    entityType: fingerprint.tag,
    url,
    context: { iframePath: [], shadowPath: [] },
    locators: { primary, fallbacks: [] },
    validation: [{ locator: primary, strategy: "css", score: 80 }],
    fingerprint: {
      type: null,
      role: null,
      ariaLabel: null,
      labelText: null,
      placeholder: null,
      name: null,
      cssClasses: [],
      ...fingerprint
    }
  };
}
