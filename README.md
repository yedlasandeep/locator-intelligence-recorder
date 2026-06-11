# Locator Intelligence Recorder

Playwright-based recorder that captures manual browser journeys, extracts element metadata, generates ranked locator candidates, validates them at capture time, and exports JSON for test automation agents.

## Quick Start

```powershell
node bin/locator-recorder.js --url https://example.com --out outputs/locator-map.json --headed
```

Interact with the opened browser. Press `Enter` in the terminal to stop recording and write the journey JSON.

Validate durability in a clean session and after reload:

```powershell
node bin/locator-recorder.js validate --input outputs/locator-map.json --report outputs/locator-health.json
```

## CLI Options

- `--url <url>`: Target app URL. Required.
- `--out <path>`: JSON output path. Defaults to `outputs/locator-map.json`.
- `--browser <chromium|firefox|webkit>`: Browser engine. Defaults to `chromium`.
- `--headed`: Show the browser. Default behavior is headed for recording.
- `--headless`: Run without a visible browser.
- `--timeout <ms>`: Auto-stop after this many milliseconds. `0` waits for Enter. Defaults to `0`.
- `--manual-auth`: Open headed validation, wait for one manual login, and keep authentication only in browser memory.
- `--guided`: Open headed validation and inspect each manually prepared state when Enter is pressed.
- `--config <path>`: Load recorder configuration, including custom loading-indicator selectors and timing.
- `--input <path>`: Recording JSON used by validation mode.
- `--report <path>`: Separate locator health report output.
- `--render-wait <ms>`: Settle time before each validation pass. Defaults to `250`.

## Output Shape

```json
{
  "generatedAt": "2026-06-09T00:00:00.000Z",
  "version": "0.4.0",
  "startUrl": "https://app.example.com",
  "pages": [],
  "journey": [],
  "locatorMap": []
}
```

Journey events include `action`, `navigation`, `dialog`, `popup`, `page-created`, `page-closed`, and `wait`. Credentials, entered values, cookies, tokens, storage state, uploaded file paths, and file contents are not exported.

For authenticated validation without persisted secrets:

```powershell
node bin/locator-recorder.js validate --input outputs/locator-map.json --report outputs/locator-health.json --manual-auth
```

Complete login, MFA, or CAPTCHA in the opened browser, then press Enter in the terminal. The session exists only in memory and is discarded when validation finishes.

For stateful live applications, guided validation is recommended:

```powershell
node bin/locator-recorder.js validate --input outputs/locator-map.json --report outputs/locator-health.json --guided
```

Create the required application state manually, focus the page or popup to inspect, and press `Enter` for a checkpoint. Repeat for other states and type `done` to export. Guided mode never navigates or reloads automatically. Missing elements remain unvalidated because they may belong to another state on the same URL.

- Hover is recorded after the pointer remains over an element for 300 ms, avoiding mouse-movement noise.
- Drag/drop is recorded as one `dragdrop` action with `sourceLocatorRef` and `targetLocatorRef`; both elements also receive independent locator-map entries.
- These interactions use the same frame and open Shadow DOM context handling as clicks and inputs.

The recorder prioritizes automation attributes such as `data-testid`, `data-test`, `data-qa`, and `automation-id`, then stable IDs, names, ARIA/placeholder/text locators, label relationships, stable CSS, and relative XPath.

Recordings from `0.3.0` onward include an element fingerprint. Validation reports classify locators as `durable`, `acceptable`, `weak`, `ambiguous`, `broken`, or `unvalidated`. Validation exits with code `2` when broken or ambiguous locators are found.

## Loading Intelligence

Loading waits are detected from DOM transitions after state-changing actions. Defaults cover semantic progress indicators, loader-like names, blocking overlays, and animated skeletons across frames and open Shadow DOM. No request or response monitoring is used.

```json
{
  "loading": {
    "includeDefaults": true,
    "selectors": [".company-spinner", "[data-loading-overlay]"],
    "appearanceTimeoutMs": 10000,
    "settleTimeoutMs": 30000,
    "quietPeriodMs": 250
  }
}
```
