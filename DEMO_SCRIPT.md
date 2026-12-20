# Demo video script — BlinkGate (target 75–90 seconds)

Record on **Windows** (the integrated camera is there) at 1080p, 30 fps, with the terminal and the overlay visible on one screen. Windows Game Bar (`Win+Alt+R`) or OBS both work.

## Before recording (5 min)

1. Windows: `cd C:\Users\<you>\blinkgate`
2. API key: `node bin\blinkgate.js set-key <YOUR_SMARTSECTRA_KEY>`
3. Clear consent so you can film the consent screen: `node bin\blinkgate.js consent reset`
4. Check the camera framing: good even light on your face, face centered, no strong backlight. The overlay shows the preview only while a request is pending.
5. Open two terminals side by side:
   - **Terminal A (the "agent")**: ready to run `node bin\blinkgate.js ask "run rm -rf build/" --detail "cwd C:\Users\<you>\project"`
   - **Terminal B (verification)**: ready to run `node bin\blinkgate.js log` and `node bin\blinkgate.js status`
6. Optional second take with Pi: install `integrations\pi\blinkgate.ts` to `%USERPROFILE%\.pi\agent\extensions\blinkgate.ts`, restart Pi, and ask it to run `rm -rf build/`.

## Shot list

| Time | On screen | Voiceover / on-screen text |
| --- | --- | --- |
| 0:00–0:08 | Cover image / repo README (`docs/media/cover.png`) | "AI agents run commands. BlinkGate makes them ask first — with two blinks." |
| 0:08–0:18 | Terminal A: run `node bin\blinkgate.js ask "run rm -rf build/" --detail "cwd C:\Users\<you>\project"` | "My agent wants to delete a build folder. It asks over a local endpoint on 127.0.0.1." |
| 0:18–0:28 | Overlay appears: **FIRST-RUN CONSENT** screen. Point at bullets: on-device, no recordings, telemetry off, camera only during a request, keyboard fallback. Click **Allow camera & continue**. | "Before the camera ever opens, BlinkGate asks for consent. Landmarks and blink detection run locally with the Presage SmartSpectra SDK. Telemetry is off, and no video is saved." |
| 0:28–0:40 | Overlay shows live camera preview, mint ring, "Waiting for your face…" → "Blink twice now", countdown bar moving. | "It waits for a stable face — 800 milliseconds — then arms a 5-second window." |
| 0:40–0:48 | **Blink twice quickly.** Dot 1 fills ("One more blink"), dot 2 fills, overlay flashes **Approved**, camera badge goes **OFF**, Terminal A prints `✓ APPROVED (double_blink, blink)` and the shell continues. | "Two short blinks: approved. The camera stops immediately — see the indicator go off." |
| 0:48–0:58 | Terminal A: run `node bin\blinkgate.js ask "sign out everywhere" --timeout 9000`; overlay arms; **hold one long blink**. Overlay shows **Denied**; Terminal A prints `✕ DENIED (long_blink, blink)` and exits 1. | "A long blink is an explicit no. Nothing runs." |
| 0:58–1:06 | Terminal A: run `node bin\blinkgate.js ask "deploy production" --timeout 4000` and look away / don't blink. Overlay times out → **Denied**. | "No answer, lost face, or no valid double blink — it fails closed." |
| 1:06–1:15 | Terminal B: `node bin\blinkgate.js log` (shows approve/deny/timeout lines). Then show `renderer/renderer.js` around `requestedMetrics: [MetricType.FACE_LANDMARKS, MetricType.BLINKING]` and `enableTelemetry: false`. | "Only a local text audit log is kept — no frames. And it requests just two metrics: face landmarks and blinking, with SDK telemetry disabled." |
| 1:15–1:25 | Optional: Pi terminal asking to run a risky command; overlay appears; blink twice; command runs. Or show `integrations/pi/blinkgate.ts` and `npm run test:pi` passing. | "The Pi extension gates risky bash commands automatically, and fails closed if BlinkGate isn't running." |
| 1:25–1:30 | End card: repo URL `github.com/DawnofGenX/blinkgate`, "Best Accessibility or Wellbeing Use", keyboard fallback line. | "BlinkGate — hands-free approval for agent actions. Repo and setup in the description." |

## Recording tips

- Use a **fresh** run for the approve take so the camera has time to produce landmarks; the first frames can be "Waiting for your face…" for a second or two — that's good footage.
- Blink deliberately: close your eyes for ~150 ms, open, wait ~250 ms, close again. Don't squint; keep your head still.
- If the overlay says "Face lost" or "slow blink ignored", that's real behavior — but re-take so the demo is crisp.
- If the webcam refuses to start, check Windows camera privacy settings (Settings → Privacy → Camera) and make sure no other app holds the camera. As a fallback for UI-only footage, run `npm run start:mock` and use the **Simulate double blink / Simulate long blink** buttons (label it as mock mode).
- Keep the terminal font large (16–18pt) so `✓ APPROVED` and `✕ DENIED` are readable.
- Trim dead air; aim for 75–90 s total. Export 1080p MP4, upload unlisted/public to YouTube or Streamable, and embed in the DEV post's **Demo** section.
