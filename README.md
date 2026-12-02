# TSOHO

School of Home Ownership website. Plain HTML, CSS and JavaScript (Alpine.js). Deployed to Cloudflare as static assets from the `public` folder. There is no build step.

Any file you add or change on the `main` branch is uploaded to Cloudflare and published automatically, usually in under 60 seconds. In Cloudflare, open the worker's **Deployments** tab to see each update.

**Live site:** tsoho.ken-22d.workers.dev

## Layout

- `public/` everything the site serves, as written
  - `config.js` non-secret settings shared by every page
  - `api.js` the one file that calls the backend
  - `styles.css` the shared stylesheet
  - `alpine-3.17.5.min.js` saved copy of Alpine.js
  - one `.html` file per page, with a matching `-page.js` for its Alpine data
- `wrangler.jsonc` worker name and the `public` folder setting
- `docs/` runbook and a note per page

## Rules

- No secrets in this repo. Keys live in Cloudflare's secret store.
- Pages never call the backend directly; they go through `api.js`.
- Check `docs/runbook.md` first when something breaks.
