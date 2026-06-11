"use strict";

const path = require("path");
const fs = require("fs");
const { createRequire } = require("module");

function loadPlaywright() {
  try {
    return require("playwright");
  } catch (localError) {
    const bundledNodeModules = path.join(
      process.env.USERPROFILE || process.env.HOME || "",
      ".cache",
      "codex-runtimes",
      "codex-primary-runtime",
      "dependencies",
      "node",
      "node_modules"
    );

    try {
      const bundledRequire = createRequire(findBundledPlaywrightPackage(bundledNodeModules));
      return bundledRequire("playwright");
    } catch (bundledError) {
      const error = new Error(
        "Unable to load Playwright. Install it locally with `npm install playwright` " +
          "or run inside the Codex bundled runtime."
      );
      error.cause = { localError, bundledError };
      throw error;
    }
  }
}

function findBundledPlaywrightPackage(nodeModulesPath) {
  const directPackage = path.join(nodeModulesPath, "playwright", "package.json");
  const directCore = path.join(nodeModulesPath, "playwright-core");
  if (fs.existsSync(directPackage) && fs.existsSync(directCore)) return directPackage;

  const pnpmPath = path.join(nodeModulesPath, ".pnpm");
  if (fs.existsSync(pnpmPath)) {
    const match = fs
      .readdirSync(pnpmPath)
      .find((entry) => entry.startsWith("playwright@"));
    if (match) {
      const nestedPackage = path.join(pnpmPath, match, "node_modules", "playwright", "package.json");
      if (fs.existsSync(nestedPackage)) return nestedPackage;
    }
  }

  return directPackage;
}

module.exports = { loadPlaywright };
