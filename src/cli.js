"use strict";

const path = require("path");
const { recordLocators } = require("./recorder");
const { hasBlockingFailures, validateRecording } = require("./validator");

async function runCli(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }

  if (options.command === "validate") {
    if (!options.input) throw new Error("Validation requires --input <recording.json>");
    if (options.manualAuth && options.explicitHeadless) {
      throw new Error("--manual-auth requires a headed browser; remove --headless");
    }
    if (options.guided && options.explicitHeadless) {
      throw new Error("--guided requires a headed browser; remove --headless");
    }
    const reportPath = options.report || path.join("outputs", "locator-health.json");
    const report = await validateRecording({ ...options, report: reportPath });
    console.log(`Validated ${report.results.length} locator map item(s).`);
    console.log(`Health: ${formatSummary(report.summary)}`);
    console.log(`Wrote ${path.resolve(reportPath)}`);
    if (hasBlockingFailures(report)) process.exitCode = 2;
    return;
  }

  if (!options.url) throw new Error("Recording requires --url <url>");
  const out = options.out || path.join("outputs", "locator-map.json");
  const recording = await recordLocators({ ...options, out });
  console.log(`Captured ${recording.journey.length} journey event(s).`);
  console.log(`Captured ${recording.locatorMap.length} locator map item(s).`);
  console.log(`Wrote ${path.resolve(out)}`);
}

function parseArgs(argv) {
  const first = argv[0];
  const command = first === "record" || first === "validate" ? first : "record";
  const args = command === first ? argv.slice(1) : argv;
  const options = {
    command,
    browser: "chromium",
    headless: command === "validate",
    timeout: 0,
    renderWait: 250
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--url") options.url = args[++index];
    else if (arg === "--out") options.out = args[++index];
    else if (arg === "--input") options.input = args[++index];
    else if (arg === "--report") options.report = args[++index];
    else if (arg === "--config") options.config = args[++index];
    else if (arg === "--browser") options.browser = args[++index];
    else if (arg === "--headed") options.headless = false;
    else if (arg === "--headless") {
      options.headless = true;
      options.explicitHeadless = true;
    }
    else if (arg === "--manual-auth") {
      options.manualAuth = true;
      options.headless = false;
    }
    else if (arg === "--guided") {
      options.guided = true;
      options.headless = false;
    }
    else if (arg === "--timeout") options.timeout = Number(args[++index]);
    else if (arg === "--render-wait") options.renderWait = Number(args[++index]);
    else if (arg === "--navigation-timeout") options.navigationTimeout = Number(args[++index]);
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

function printHelp() {
  console.log(`Locator Intelligence Recorder

Record:
  node bin/locator-recorder.js record --url <url> [--out outputs/locator-map.json]
  node bin/locator-recorder.js --url <url> [--out outputs/locator-map.json]

Validate:
  node bin/locator-recorder.js validate --input <recording.json> [--report outputs/locator-health.json]
  node bin/locator-recorder.js validate --input <recording.json> --manual-auth
  node bin/locator-recorder.js validate --input <recording.json> --guided

Options:
  --url <url>                         Target application URL
  --out <path>                        Recording output path
  --input <path>                      Existing recording to validate
  --report <path>                     Durability health report path
  --config <path>                     Recorder JSON configuration path
  --browser <chromium|firefox|webkit> Browser engine, default chromium
  --headed                            Show browser
  --headless                          Run headless
  --timeout <ms>                      Recording auto-stop; 0 waits for Enter
  --render-wait <ms>                  Validation render settle time, default 250
  --navigation-timeout <ms>           Validation page-load timeout
  --manual-auth                       Login once in a headed, in-memory browser session
  --guided                            Manually create states and press Enter to validate checkpoints
  --help                              Show this help
`);
}

function formatSummary(summary) {
  return Object.entries(summary).map(([status, count]) => `${status}=${count}`).join(", ");
}

module.exports = { parseArgs, runCli };
