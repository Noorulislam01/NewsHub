# NewsHub — workflow notes

## Build & deploy rules (user preference)

- For code changes, commit and push to `main` (the website deploys from there). Do NOT build the Android APK unless the user explicitly asks (e.g. "build the app").
- Only run `npm run build` / `npx cap sync` / `gradlew assembleDebug` when a mobile build is requested.

## Useful commands

- Web build: `npm run build` (outputs to `dist/`)
- Android APK: `npm run build && npx cap sync android && cd android && ./gradlew assembleDebug` → `android/app/build/outputs/apk/debug/app-debug.apk`
- Releases: APKs are published via `gh release create` on GitHub Releases.

## Architecture pointers

- News sources: `src/features/news/newsSources.js` (RSS feeds + `searchHost` for Google News fallback). Adding a source also requires allowlisting its host in `api/news-feed.mjs` (`ALLOWED_HOSTS`) and a one-time enable flag in `src/features/preferences/preferences.js` for existing users.
- Book reader: `src/features/books/BooksPage.jsx` (pdf.js with a pre-warmed spare worker, cover caching, OCR via tesseract.js + `/api/reader-clean`).
