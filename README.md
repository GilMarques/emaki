# Emaki 絵巻 

**Emaki** is a fast, no-nonsense book and comic reader for mobile. Inspired by Perfect Viewer's "does the basics, does them well" philosophy, it's built on Angular + Ionic + Capacitor so the UI stays web-native while the renderer can graduate to native code where it matters.

## Quick start

```bash
npm install
npm start      # dev server at http://localhost:4200
npm run build  # production build → www/
```

## GitHub Pages

Pushing to `master` deploys the static build via `.github/workflows/deploy-pages.yml`.
The workflow builds with the repository's Pages base path, copies `index.html`
to `404.html` so client-side routes survive refreshes, and publishes `www/`.

Provider browsing needs an external CORS proxy on Pages: `window.__EMAKI_PROXY__`
must point to one, because the development proxy at `127.0.0.1:4300` is not
deployed.
