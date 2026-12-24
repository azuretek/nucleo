# docs-site

The builder for Núcleo's docs website. It renders this repo's `docs/` and is published two ways by the `docs-pages` job in `.github/workflows/distro.yml`: to GitHub Pages at https://azuretek.github.io/nucleo/, and as the `docs-site` workflow artifact, a root-path build that the host serving https://docs.azuretek.com pulls.

It is the OpenClaw docs site builder (`openclaw/docs`, MIT), vendored and rebranded. `scripts/docs-site/brand.mjs` owns Núcleo's name and every link the site shows, and rewrites links in the docs content so they go to Núcleo, never to OpenClaw. The builder's own tests, visual checks, translation tooling and Cloudflare publishing were left out; `brand.test.mjs` runs in the job.

Build locally with Node 26:

```
cd distro/docs-site
npm ci
rm -rf docs && cp -R ../../docs docs
npm run docs:build          # dist/docs-site; set DOCS_SITE_BASE_PATH=/nucleo for the Pages layout
```
