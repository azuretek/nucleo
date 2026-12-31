# docs-site

The builder for Núcleo's site. It renders Núcleo's own pages from `distro/docs/site`, the Núcleo app's pages from `docs/site` in [azuretek/chela](https://github.com/azuretek/chela), and the list of changes Núcleo carries from the patch files in `distro/patches/`, and is built by the `docs-pages` job in `.github/workflows/distro.yml` and published two ways: to GitHub Pages at https://azuretek.github.io/nucleo/, by the `docs-deploy` job that follows it, and as the `docs-site` workflow artifact, a root-path build that the host serving https://nucleo.azuretek.com pulls.

The site carries only what is Núcleo's own. A link to any other docs page goes to the same page in [OpenClaw's documentation](https://docs.openclaw.ai), because Núcleo behaves as OpenClaw does there.

It is the OpenClaw docs site builder (`openclaw/docs`, MIT), vendored and rebranded. `scripts/docs-site/brand.mjs` owns Núcleo's name and the link rules, and `scripts/docs-site/assemble.mjs` builds the site's source. The logo is in `distro/brand`. The builder's own tests, visual checks, translation tooling and Cloudflare publishing were left out; `brand.test.mjs` runs in the job.

Build locally with Node 26:

```
cd distro/docs-site
npm ci
node scripts/docs-site/assemble.mjs --chela <checkout of azuretek/chela>
npm run docs:build          # dist/docs-site; set DOCS_SITE_BASE_PATH=/nucleo for the Pages layout
```
