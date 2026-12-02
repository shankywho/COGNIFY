# Demo GIF recording script (60–90 seconds)

Goal: show a run failing, then resuming from the failed step.

Setup: dark theme, 1280×800 window, a fresh guest session, a spare URL that returns 200 to a POST (for example your own request bin).

| Time | Action | What the viewer sees |
|---|---|---|
| 0–8 s | Landing page, click **Try the live demo** | Guest dashboard, no sign-up |
| 8–20 s | Open sample **3. Failing webhook**, click Run, open the run view | AI step completes |
| 20–35 s | Wait | Webhook step retries with backoff, then fails |
| 35–50 s | Back on the canvas, change the webhook URL to the working one, save | One config edit |
| 50–65 s | Return to the failed run, click **Retry** | Earlier steps show CACHED; only the webhook runs |
| 65–75 s | Wait for completion | Run COMPLETED |
| 75–90 s | Optional: run sample **2**, approve it | Pause and resume on approval |

Export: GIF at about 960 px wide, ideally under 8 MB. Save as `cognify-client/public/demo.gif`; the landing page shows it automatically. Embed the same file in the README where the TODO is.
