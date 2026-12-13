# Nexara Browser

Nexara is an Electron desktop browser with a custom purple interface and a built-in personal workspace.

## Requirements
- Node.js 20 or newer
- npm

## Install and run
```bash
npm install
npm start
```

## Build packages
```bash
npm run dist:win          # Windows installer + portable build
npm run dist:linux       # Linux AppImage, deb, and rpm
npm run dist:linux:appimage
npm run dist:linux:deb
```

Linux packages must be built on Linux (or in a compatible Linux CI environment). Windows packages should be built on Windows or with the appropriate Wine tooling.

## Current development notes
- The browser uses Electron's bundled Chromium runtime. A separate Chromium download is not required.
- The address bar currently uses DuckDuckGo as its temporary search provider. Findrix is planned as a future independent search engine.
- NexAI's old embedded provider credential was removed. Do not put private API keys in renderer HTML or JavaScript. A secure backend integration is planned.
- The custom start page stores user data locally in the Nexara origin.
