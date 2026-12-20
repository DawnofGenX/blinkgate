# BlinkGate

**Approve AI agent actions with two blinks.**

BlinkGate is a tiny desktop overlay that lets a human approve or deny a risky action an AI agent wants to run — hands-free, with a deliberate **double blink** read from an ordinary webcam. Built with the **[Presage SmartSpectra SDK](https://github.com/Presage-Security/SmartSpectra)** for the *Presage SmartSpectra SDK Challenge: Round Two* (Best Accessibility or Wellbeing Use).

![BlinkGate cover](docs/media/cover.png)

- **Two short blinks** → approve
- **One long blink** → deny
- **No face / no double blink in the 5s window / timeout** → deny (fail closed)
- **Keyboard fallback always works** → `Enter` approves, `Esc` denies

## How it works

```
agent / CLI ──POST /ask──▶ BlinkGate main process (127.0.0.1:47831)
                                │  pending request, fail-closed timer
                                ▼
                          overlay window (Electron)
                                │  SmartSpectra SDK (renderer + preload bridge)
                                │  FACE_LANDMARKS + BLINKING only, telemetry off
                                ▼
                          BlinkMachine (pure, deterministic state machine)
   face stable 800 ms ─▶ armed, 5 s blink window ─▶ 2 short blinks = approve
                                              └─▶ long blink ≥ 900 ms = deny
                                │
                                ▼
                decision returned to agent + local JSONL audit entry
```

### SmartSpectra signals used

BlinkGate requests **only** two SmartSpectra metrics — no pulse, breathing, expressions, talking, EDA, or LLM Insights:

| Metric | How it is used |
| --- | --- |
| `FACE_LANDMARKS` (478 points, `stable` flag) | Eye Aspect Ratio (EAR) from MediaPipe indices `33/133/159/145` and `362/263/386/374`; also face presence and landmark stability gating |
| `BLINKING` (`DetectionStatus.detected`) | Corroborates closure alongside EAR |

Signal logic (`src/blink-machine.js`):

- **Arming:** the face must be present and stable (`landmarks.stable`) for **800 ms** before any blink counts. A closure already in progress when the prompt arms is ignored until the eyes reopen.
- **Baseline-adaptive EAR:** the open-eye EAR level is tracked per session; a closure is `ear < max(0.15, baseline × 0.62)` (or SDK `blinking.detected === true`).
- **Short blink:** closure lasting **60–480 ms**.
- **Approve:** two short blinks with an open-eye gap of **80–1500 ms** inside a **5 s** window.
- **Deny:** a single closure of **≥ 900 ms** (long blink), window expiry, face loss, or timeout.
- **Fail closed:** default request timeout 20 s (60 s while the first-run consent screen is up); a stalled camera or missing renderer also ends in deny.
- **Fallbacks:** `Enter` / `Esc` keyboard override; a slow blink (480–900 ms) is ignored and resets the attempt.

## Privacy & consent

- **First-run consent screen** before the camera is ever opened. Stored at `~/.config/blinkgate/config.json` (mode `0600`). `blinkgate consent reset` clears it.
- **Camera only while a decision is pending.** The renderer starts the SDK when a request arrives and stops/destroys it and clears the preview the moment the decision is made. The camera indicator turns off.
- **On-device processing.** Face landmarks and blink detection run locally via the SmartSpectra SDK. BlinkGate never saves or uploads video or images.
- **Telemetry explicitly disabled:** `new SmartSpectraSDK({ enableTelemetry: false, ... })`. SmartSpectra measurement still authenticates online (SDK requirement); no LLM Insights or third-party AI service is used.
- **Minimal metrics:** only `FACE_LANDMARKS` and `BLINKING`.
- **Local audit log only:** `~/.local/share/blinkgate/audit.jsonl` (mode `0600`) stores timestamp, action text, decision/reason/method, blink durations/gap, elapsed ms. No frames, no landmarks, no physiology.
- **Not a medical or security device.** BlinkGate is an input gesture and an intentionality check, not a diagnosis or a liveness/anti-spoofing system. SmartSpectra metrics are for general wellness and are not FDA-cleared.

## Quick start

**Requirements:** Node.js ≥ 20, npm, a webcam, and a free SmartSpectra API key from the [Presage developer portal](https://physiology.presagetech.com/auth/register). The SDK requires network access to authenticate a measurement (no offline mode).

```bash
# 1. Install
npm install

# 2. Add your SmartSpectra API key (stored 0600) — or export SMARTSPECTRA_API_KEY
node bin/blinkgate.js set-key <YOUR_SMARTSPECTRA_API_KEY>

# 3. Start BlinkGate (builds the renderer bundle, then launches Electron)
npm start

# 4. In another terminal, ask for approval
node bin/blinkgate.js ask "run rm -rf build/" --detail "cwd ~/project"
# exit 0 = approved, exit 1 = denied, exit 2 = BlinkGate unreachable (fail closed)
```

On first use the overlay shows the consent screen. Click **Allow camera & continue** (or press `Enter`). Then **blink twice quickly** when the ring turns mint green.

> **Challenge perk:** the first 250 participants can redeem SmartSpectra Premium code `PRESAGEDEV26` (2 months, redeem by Jan 4, 2027) at [physiology.presagetech.com](https://physiology.presagetech.com). The free plan is enough for BlinkGate.

### Mock mode (no webcam / no API key)

```bash
npm run start:mock
```

The overlay runs the same `BlinkMachine` with synthetic frames and exposes **Simulate double blink / Simulate long blink / Lose face** buttons. Useful for UI work and automated E2E tests.

### Running on Windows

The camera is a Windows device on this WSL2 machine, so the live demo can run natively on Windows:

```powershell
cd C:\Users\<you>\blinkgate
npm install
npm run build
node bin\blinkgate.js set-key <YOUR_KEY>
npm start
```

If npm blocks dependency install scripts (npm 11+ `install-scripts` gate), run:

```powershell
npm install-scripts approve electron esbuild koffi protobufjs
```

and ensure the Electron binary is installed (`node node_modules\electron\install.js`, or set `ELECTRON_MIRROR` to a reachable mirror). Linux/macOS work the same way without the Windows notes.

### Linux sandbox note

If Electron refuses to start because of the `chrome-sandbox` setuid helper, run `npm run build && ./node_modules/.bin/electron . --no-sandbox` (the E2E script already passes `--no-sandbox`).

## CLI

```
blinkgate ask "<action>" [--detail "..."] [--timeout ms] [--json]
blinkgate status
blinkgate log [--limit N]
blinkgate set-key <SMARTSPECTRA_API_KEY>
blinkgate consent reset
```

`ask` exit codes: `0` approved, `1` denied/timeout, `2` BlinkGate unreachable (fail closed).

## HTTP API (any agent or script)

`POST http://127.0.0.1:47831/ask` with `Content-Type: application/json`:

```json
{ "action": "run rm -rf build/", "detail": "cwd ~/project", "timeoutMs": 20000 }
```

Response (200):

```json
{
  "id": "…", "decision": "approve", "reason": "double_blink",
  "method": "blink", "blinks": [140, 150], "gapMs": 230,
  "action": "run rm -rf build/", "timeoutMs": 20000
}
```

- Binds **127.0.0.1 only**; requests with a browser `Origin` header are rejected; `Content-Type` must be `application/json`; optional shared token via `BLINKGATE_TOKEN` / `X-BlinkGate-Token`.
- One pending approval at a time; concurrent requests are denied with `reason: "busy"`.
- `GET /health` returns `{ ok: true, service: "blinkgate", version }`.

## Pi integration

Copy [`integrations/pi/blinkgate.ts`](integrations/pi/blinkgate.ts) to `~/.pi/agent/extensions/blinkgate.ts` and reload Pi (`/reload`).

- Hooks `tool_call` for `bash` commands matching risky patterns: recursive delete, `git push`, history rewrite, `sudo`, recursive `chmod`/`chown`, `curl | sh`, raw disk writes, shutdown/kill, package publish, PR merge, credential access, infra changes, force overwrite.
- Approved risky commands proceed; denied or unreachable commands return `{ block: true }` with a clear reason (fail closed). Set `BLINKGATE_FAIL_OPEN=1` to allow on unreachable instead.
- Safe commands are never sent to BlinkGate.

Verified without needing Pi installed: `npm run test:pi` bundles the extension, mocks the Pi helper, and exercises safe/allow/deny/unreachable/fail-open paths against the real server.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `SMARTSPECTRA_API_KEY` | — | SmartSpectra API key (overrides stored key) |
| `BLINKGATE_PORT` | `47831` | Local approval HTTP port (127.0.0.1) |
| `BLINKGATE_TIMEOUT_MS` | `20000` | Default approval timeout |
| `BLINKGATE_TOKEN` | — | Optional shared token for `/ask` |
| `BLINKGATE_CONFIG_DIR` | `~/.config/blinkgate` | Config directory (`config.json`, mode 0600) |
| `BLINKGATE_DATA_DIR` | `~/.local/share/blinkgate` | Audit log directory |
| `BLINKGATE_MOCK` | — | `1` = synthetic signal mode |
| `BLINKGATE_E2E` | — | `1` = self-contained mock E2E harness |

## Verification

```bash
npm test        # 28 unit tests: EAR, blink state machine, HTTP server, audit, config
npm run test:pi # Pi extension gate paths against the real server
npm run e2e     # Electron under Xvfb: consent-free mock flows, real HTTP + overlay + audit
```

What is covered:

- **28/28 unit tests pass:** landmark EAR math, double-blink approval with durations/gap, long-blink deny, single-blink/window expiry, timeout with no face, face-loss reset, too-fast/slow/gap-too-long gesture handling, keyboard override finality, HTTP validation/origin/timeout/token checks, audit-log permissions, config key/consent storage.
- **6/6 E2E checks pass** under `xvfb-run` + Electron 43.8.1: double blink → approve (`blinks:[132,132], gapMs:231`), long blink → deny, timeout → deny, window expiry → deny, empty action rejected, audit log contains 4 decision entries with no frame data.
- **Pi extension checks pass:** safe commands ungated, risky approved allowed, risky denied blocked, unreachable blocked (fail closed), explicit fail-open allowed.
- **CLI checks pass:** `status`, `ask` exit codes 0/1/2, `--json`, `set-key` (0600 config), `consent reset`, `log`.
- **UI verified by screenshots** (consent + armed overlay) in `docs/media/`.

Live-camera mode requires a SmartSpectra API key and a camera; see the demo video for the live run.

## Project structure

```
main.js                      Electron main: overlay, HTTP server, pending state, audit, consent, E2E harness
preload.js                   Loads the official SmartSpectra preload bridge + BlinkGate IPC
renderer/
  index.html, styles.css     Overlay UI (idle / consent / request / result)
  renderer.js                SmartSpectra renderer SDK, metrics → EAR frames, BlinkMachine, UI, mock signals
src/
  landmarks.js               EAR from 478-point face landmarks
  blink-machine.js           Pure deterministic blink state machine (arming, double blink, long blink, timeout)
  server.js                  Local 127.0.0.1 approval HTTP server
  audit.js                   Local JSONL audit log (0600)
  config.js                  Config + consent storage (0600)
bin/blinkgate.js             CLI for agents/shells
integrations/pi/blinkgate.ts Pi tool_call gate (fail-closed)
scripts/verify-pi-extension.js
test/*.test.js               node:test unit tests
docs/media/                  Cover, consent and armed overlay screenshots
DEMO_SCRIPT.md               Demo video shot list
```

## Limitations & honest notes

- BlinkGate is **an intentionality gesture, not authentication or liveness detection**. A recording of someone blinking could fool it; don't use it as a security boundary.
- SmartSpectra's face landmarks/blink detection work best with a centered, evenly lit, unobstructed face. If the face is lost, arming restarts; if no valid double blink arrives, the request is denied.
- The SDK authenticates online to start a measurement; BlinkGate has no offline measurement path.
- Desktop Electron app only (Linux x64, Windows x64, macOS arm64 per the Node SDK). No mobile/web build.
- One pending approval at a time by design (concurrent requests are denied).

## License & credits

BlinkGate source is MIT licensed (see [LICENSE](LICENSE)). The SmartSpectra SDK and its native runtime packages are proprietary to Presage Technologies and remain under their own license terms. Built for the [Presage SmartSpectra SDK Challenge: Round Two](https://dev.to/challenges/presage-2026-12-09).
