# Runbook

Symptom, then where to look first.

| Symptom | Look here first |
|---|---|
| Site shows an old version | Cloudflare > tsoho > Deployments: did the latest build succeed? |
| "Latest build failed" | Click the failed build and read the log. Check `wrangler.jsonc` is in the repo root and `public/` exists. |
| Page blank or broken | Browser: right-click > Inspect > Console for red errors, then Network tab for failed files. |
| Data not loading or saving | Browser Network tab (status code), then the backend's request history, then the worker logs. |
| Worker URL gives an error | Cloudflare > tsoho > Domains: is the Worker URL toggle on? |

## Notes

- Worker logs are off by default. Turn on Logs in Cloudflare > tsoho > Settings > Observability if you need them.
- The page that failed, what you clicked, and the time help the next person diagnose it.
