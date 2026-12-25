<div align="center">

# rj-terabox

**The zero-telemetry, ad-free personal web workspace for media, design, and developer utilities.**

[![Nuxt 3](https://img.shields.io/badge/Nuxt_3-00DC82?style=flat&logo=nuxtdotjs&logoColor=white)](https://nuxt.com)
[![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_CSS_v4-06B6D4?style=flat&logo=tailwindcss&logoColor=white)](https://tailwindcss.com)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![100% Client-Side](https://img.shields.io/badge/Privacy-100%25_Client--Side-10B981?style=flat)](https://github.com/pujahalder34675-creator/rj-terabox)
[![Zero Ads](https://img.shields.io/badge/Ads-Zero_Adware-black?style=flat)](https://github.com/pujahalder34675-creator/rj-terabox)
[![License](https://img.shields.io/badge/License-PolyForm_Noncommercial-blue?style=flat)](LICENSE)

[**Repository**](https://github.com/pujahalder34675-creator/rj-terabox) • [**Features**](#available-features) • [**Tech Stack**](#tech-stack) • [**Open Source Credits**](#open-source-credits--scraper-inspirations) • [**Self-Hosting**](#local-development) • [**Contribution**](#contribution-guide) • [**Bahasa Indonesia**](#bahasa-indonesia)

</div>

---

> **The Anti-SaaS & Ad-Free Manifesto:**  
> Stop paying \$20/month SaaS subscriptions for basic utilities or wrestling with ad-choked downloaders that track your data. rj-terabox brings together multi-platform media downloaders, developer forensic utilities, and client-side design tools into one unified, distraction-free workspace.

### Why rj-terabox?

- **100% Client-Side Privacy**: Almost all file tasks (image compression, background removal, PDF manipulation, audio cutting, and data hashing) run directly inside your browser via WebAssembly, Web Crypto, and HTML5 Canvas. Your files never touch a remote server.
- **Zero Adware & Zero Pop-ups**: Clean, unboxed interface built with dark mode design tokens and keyboard ergonomics (`Cmd+K`).
- **Forensic Developer & AI Suite**: Audit AI-generated code templates with **SlopSpector**, analyze AI agent security with **SkillSpector**, extract design tokens with **Design Extractor**, and style documents with **Markdown Studio**.
- **No Token Burn**: Zero reliance on expensive, fragile third-party AI APIs for core utilities. Fast, offline-friendly, and cost-free forever.

---

## Available features

### 1. Media downloaders

All downloaders use a unified dashboard omnibar with auto-detection and a streaming backend proxy to prevent CORS issues.

- **TikTok Downloader**: download HD video without watermark, extract MP3 audio, and save photo slides as a ZIP archive.
- **Instagram Downloader**: download Reels, single photos, and multi-slide carousels packed directly into a ZIP file.
- **YouTube Downloader**: download MP4 videos (1080p, 720p, 360p), YouTube Shorts, and extract MP3 audio.
- **Twitter / X Downloader**: download MP4 video clips and animated GIFs from posts.
- **Spotify Downloader**: fetch track metadata, high-resolution album cover art (640x640), and MP3 audio streams.
- **SoundCloud Downloader**: download songs, DJ mixes, podcasts, and original artwork.
- **Facebook Downloader**: download public videos and Facebook Reels in HD/SD quality.
- **CapCut Downloader**: download clean template videos without app watermarks or overlays.
- **[TeraBox Player & Downloader](#terabox-player)** opens public and protected shares, browses folders, checks for short previews and renews long playback. Choose a quality, download individual originals or a ZIP, or save MP4 with audio. Supported browsers can pause large MP4 and TS saves. Preview images, audio and PDFs, share clean links and bookmark them locally.

### 2. Images and visual assets

Every tool in this section runs entirely in the browser using WebAssembly, the Canvas API, or Web Workers.

- **Image Compressor**: compress PNG, JPG, WebP, SVG, AVIF, and GIF images with a visual comparison slider (split slider and side-by-side modes) before downloading.
- **Image Format Converter**: batch convert between PNG, JPG, WebP, AVIF, BMP, and ICO favicon formats with one-click ZIP export.
- **Background Remover**: remove image backgrounds automatically using a WebAssembly neural segmentation model without uploading files to any server.
- **Sticker Studio**: create WhatsApp and Telegram stickers with auto white outlines, custom captions, and 512x512 WebP export.
- **Anime Scene Search**: identify anime titles, episode numbers, and timestamps from screenshot frames using trace.moe.
- **SVG Optimizer**: strip unnecessary Figma and Illustrator metadata, minify SVG paths, and export Vue 3 or React components.
- **Code to Image Studio**: turn code snippets into macOS or Windows styled screenshots with PrismJS syntax highlighting and gradient backgrounds.
- **Device Mockup Studio**: wrap application screenshots into iPhone 16 Pro, MacBook M3, or clay 3D device frames for portfolios.
- **QR Code Generator**: create custom QR codes with color controls, error correction levels, logo placement, and SVG/PNG export.
- **Brat Text Generator**: generate Charli XCX Brat album style text with blur effects and word-by-word animated GIF export.
- **PDF Studio**: merge PDFs, split or extract pages, and convert photos to PDF documents in the browser via pdf-lib.
- **Video to GIF & Video Resizer**: trim clip length, adjust resolution, configure FPS, and convert videos to GIF directly in the browser.
- **Teleprompter Video Studio**: webcam recorder with floating cue cards, adjustable pace timers, and keyboard hotkeys.

### 3. Colors and typography

- **Color Palette Generator**: build balanced palettes, check WCAG contrast compliance (AA/AAA), and export CSS custom properties.
- **Color Converter & Picker**: visual picker with two-way translation between HEX, RGB, CMYK, HSL, HSV, and shade matrix calculations.
- **Font Library**: search and test hundreds of Google Fonts and DaFont typefaces with live text specimens and font downloads.
- **Markdown Studio**: live typography editor with 5 themes, GitHub callouts, Prism syntax highlighting, rich text clipboard copy, and print-to-PDF export.
- **Open Graph Previewer**: preview and debug social sharing cards for Twitter, Discord, WhatsApp, LinkedIn, Facebook, and Google Search.

### 4. Developer and security

- **SkillSpector**: static AST security inspector for AI agent skill files (SKILL.md) to detect prompt injections, secret token leaks, and risky bash commands.
- **SlopSpector**: forensic web inspector to detect AI boilerplate templates (v0, Lovable, Bolt), buzzwords, and default styling fingerprints.
- **Link Bypasser & Redirect Tracer**: trace complete HTTP redirect chains, bypass shortener link hops, and strip marketing tracking parameters (UTM, igsh).
- **Web Security Header Inspector**: audit HTTP security headers (CSP, HSTS, X-Frame-Options, Permissions-Policy) and generate remediation snippets.
- **Base64 & Hash Studio**: encode files to Base64 and compute SHA-256 / SHA-512 cryptographic hashes using the native Web Crypto API.
- **JSON Studio & Visualizer**: convert JSON to TypeScript (`interface`/`type`), Zod Schema, Go Struct, Rust Struct, and Python (Pydantic), or explore payloads with interactive 2D node graphs and searchable tree views.
- **PairDrop**: direct, encrypted peer-to-peer file sharing between devices on the same local network using WebRTC without cloud storage.
- **Doc to Markdown**: convert documents and screenshots into structured GitHub Markdown.
- **LRC Lyrics Studio**: generate synchronized .lrc lyrics with LRCLIB integration and automatic Romaji transliteration for Japanese tracks.

---

## Tech stack

- **Framework**: Nuxt 3 (Vue 3 + Nitro Engine)
- **Styling**: Tailwind CSS v4 with design tokens
- **Icons**: Iconoir (`@iconoir/vue`)
- **Key libraries**: VueUse, JSZip, pdf-lib, PrismJS, mediabunny, ofetch
- **Backend scraper**: Nitro server routes with Cobalt API fallback

---

## Open-Source Credits & Scraper Inspirations

rj-terabox stands on the shoulders of the open-source community. We gratefully acknowledge the following open-source engines, scrapers, APIs, and libraries that power or inspired features across this workspace:

| Feature / Domain | Project / Source | Role & Attribution |
| :--- | :--- | :--- |
| **AI Skill Security Inspector** | [NVIDIA SkillSpector](https://github.com/NVIDIA/SkillSpector) by NVIDIA | Static AST security audit architecture and threat heuristics for AI agent skills (`SKILL.md`) in SkillSpector. |
| **Media Downloader Fallback** | [Cobalt](https://github.com/imputnet/cobalt) by imputnet | Smart auto-fallback engine for YouTube, Instagram, TikTok, Twitter/X, and SoundCloud stream resolution. |
| **TikTok & Instagram Engine** | [TikWM](https://www.tikwm.com) & SnapInsta | Direct mobile API resolvers and CDN unpackers for watermark-free videos, audio, and photo slides. |
| **TeraBox Downloader** | TeraBox ndus Session Resolver | Direct cloud file link generation and cookie session handling. |
| **LRC Lyrics Studio** | [LRCLIB](https://lrclib.net) | Community-driven synchronized lyrics database with zero-latency line-by-line sync. |
| **Anime Scene Search** | [trace.moe](https://github.com/soruly/trace.moe) by soruly | Reverse anime image search API for scene identification and timestamp matching. |
| **P2P File Transfer** | [PairDrop](https://github.com/schlagmichdoch/pairdrop) / [Snapdrop](https://github.com/RobinLinus/snapdrop) | Peer-to-peer WebRTC local network sharing architecture and pairing workflow. |
| **Background Remover** | [@imgly/background-removal](https://github.com/imgly/background-removal-js) | 100% Client-side in-browser neural segmentation using ONNX WebAssembly. |
| **PDF Manipulation** | [pdf-lib](https://github.com/Hopding/pdf-lib) by Hopding | Client-side PDF page merging, splitting, and image-to-PDF compilation. |
| **SVG Optimizer** | [SVGO](https://github.com/svg/svgo) | SVG cleanup algorithms, path simplification, and metadata stripping. |
| **Design & Token Forensic** | [Dembrandt](https://dembrandt.com) & [tasteskill / SlopSpector](https://github.com) | Design token extraction and anti-slop forensic heuristic rules. |
| **Typeface Catalog Explorer** | [DaFont](https://www.dafont.com) & [Google Fonts](https://fonts.google.com) | Live font specimens, category scraping, and specimen testing for Font Library Studio. |
| **Client-Side ZIP Archiving** | [JSZip](https://github.com/Stuk/jszip) | In-browser client-side ZIP packaging for batch downloader queues and media slides. |
| **Iconography** | [Iconoir](https://iconoir.com) | Open-source minimal SVG icon library (`@iconoir/vue`). |
| **Syntax Highlighting** | [PrismJS](https://prismjs.com) | Lightweight, accessible syntax highlighting for Markdown Studio and Code to Image. |

---

## Contribution guide

rj-terabox is an open-source project. Contributions for new tools, bug fixes, or scraper improvements are welcome.

All contributions must go through a standard GitHub Pull Request (PR). Every PR is reviewed and tested by the project owner before being merged into the main branch.

### Workflow:

1. **Fork the repository**
   Click the **Fork** button at the top right of this repository to create a copy under your GitHub account.

2. **Clone your fork locally**
   ```bash
   git clone https://github.com/<your-username>/rj-terabox.git
   cd rj-terabox
   ```

3. **Install dependencies**
   ```bash
   npm install
   ```

4. **Create a new branch**
   Use a concise branch name that describes your change:
   ```bash
   git checkout -b feat/your-feature-name
   # or
   git checkout -b fix/scraper-issue
   ```

5. **Build your feature following project rules**
   If you add a new tool or downloader, register it in the **5 synchronization points** (refer to `AGENTS.md` and `DESIGN.md`):
   - **Search palette**: add the tool entry in `composables/useSearch.ts`.
   - **Internationalization (i18n)**: add dictionary entries in `composables/useI18n.ts` for both Indonesian (`id`) and English (`en`).
   - **Sidebar navigation**: register the route in `components/layout/AppSidebar.vue`.
   - **Brand icon**: use `@iconoir/vue` or add a clean SVG in `components/ui/BrandIcon.vue` for external brands.
   - **README documentation**: add the tool description to both the English and Indonesian feature catalogs in `README.md`.

   **Key styling standards:**
   - Use atomic UI components from `components/ui/` (`Button`, `Input`, `Card`, `Badge`). Avoid inline raw HTML tags with inconsistent utility classes.
   - Follow the **Anti-Over-Carding** rule: do not wrap solitary icon buttons, small triggers, or inline notices in heavy card containers. Keep them unboxed and clean.
   - Client-side tools must not send user data (images, documents, text) to the server unless external resolution is strictly required.

6. **Run type verification**
   Make sure there are zero TypeScript compiler errors:
   ```bash
   npx vue-tsc --noEmit
   ```
   This command must exit with code 0.

7. **Commit and push**
   ```bash
   git add .
   git commit -m "feat: add new tool name"
   git push origin feat/your-feature-name
   ```

8. **Open a Pull Request**
   - Go to the main repository: `https://github.com/pujahalder34675-creator/rj-terabox`.
   - Click **Compare & pull request**.
   - Write a clear summary of what was added or fixed, and include a screenshot for visual changes.
   - The owner will review your PR for functionality, styling consistency, and security before merging.

---

## Local development

Use the Node.js version in [.node-version](.node-version) and pnpm 11.25.0. FFmpeg is optional for server-side media conversion.

Create a temporary source copy for dependency installs and generated files.

```bash
git clone https://github.com/darksarkar28-boop/tera-rj.git
cd tera-rj

app_dir="$(mktemp -d)"
git archive HEAD -- . ':(exclude)vendor' | tar -x -C "$app_dir"
cd "$app_dir"
cp .env.example .env
pnpm install --frozen-lockfile
pnpm dev
```

Open `http://localhost:3000`. To validate and run the production build from the source copy:

```bash
pnpm lint
pnpm typecheck
pnpm build
pnpm test
node --env-file-if-exists=.env .output/server/index.mjs
```

### Cloudways Velocity and PM2

Select the repository root, Node 24 and pnpm. Build with `pnpm build` and keep the generated `.output` directory. If the host asks for a script path, enter `server.js`. If it asks for a shell command, use `pnpm start`. Both launch the production Nitro server. On older revisions without the launcher, set the entry file to `.output/server/index.mjs` directly.

Set `PORT=3000` to match the default upstream and `NITRO_HOST=127.0.0.1` when Nginx runs on the same host. Keep provider credentials in runtime settings. Save and redeploy, then check the temporary domain and `/d/terabox`. If PM2 reports a missing script after a successful build, verify the root directory, entry file and deployed branch.

### Docker deployment

```
docker build -t rj-terabox .
docker run --rm --name rj-terabox -p 3000:3000 --env-file .env rj-terabox
```

Copy `.env.example` to `.env` if needed. On a container host, use the root Dockerfile, route traffic to port 3000, and set credentials in the host's environment settings. The image contains FFmpeg and the bundled yt-dlp executable.

### TeraBox player

Open [the local player](http://localhost:3000/d/terabox) and choose **Play & Download**, or paste a single share into the dashboard. Only open files you have permission to access. The app accepts a code from the link or prompts for it. The first playable video starts muted. Choose **Click to play** if your browser blocks autoplay. **Share** (on supported devices), **Copy link** and local history keep the share identifier and remove codes, other query parameters and fragments. **Clear recent** keeps bookmarks. Unpin a bookmark before clearing it.

| Setup | What to configure |
| --- | --- |
| Public links | Viewers need no key. If configured sessions and the private Worker return no files, the server tries HNN with the public share identifier, then an apisku instance if you set `APISKU_API_URL`, then the official public page. The hosted apisku catalog no longer lists TeraBox. To use only the public page, set `TERABOX_PUBLIC_PROVIDERS=false` and leave the session, Worker and hosted copy directory unset. Some public pages list files without exposing playable media. In that case, use **Open on TeraBox**. |
| Protected links | Set `TERABOX_COOKIE` in the server environment to a current session you control, such as `ndus=YOUR_SESSION`. Separate multiple sessions with commas. Alternatively configure the private Worker below. Restart Nuxt after changing environment variables. |
| Private HNN | For a trusted self-hosted instance only, set `HNN_WORKER_API_URL` and `TERABOX_ALLOW_HNN_PASSWORD=true`. HNN uses a query string for the code. Disable request URL logging upstream. Default public providers never receive submitted codes. |

Keep secrets out of the frontend, Git, and public logs. The player proxies media through temporary, opaque IDs valid for up to 30 minutes on one server process. Use one instance or sticky routing. During playback the player requests fresh links after 28 minutes. It matches the same video and restores the playback position and quality when available. The extraction code stays in memory for renewal while the share is open. Reopen the share if renewal fails. The server reads up to 100 files through three folder levels and limits direct listing requests to 24. Results depend on the files and download links supplied by the provider.

**Optional public copies for your own videos**

If you already have an MP4 that you are authorized to make public, the player can serve it without an external request, credential or player API. This only works for files you provide. There is no automatic import from TeraBox.

1. Choose a dedicated read-only directory outside the repository and web root. Every matching MP4 there is public to anyone with its identifier. Use this only for public uploads. Do not put protected or private files there.
2. For a public link ending in `/s/1Example`, put the browser-compatible MP4 at `/srv/public-videos/1Example.mp4`. Set `TERABOX_PUBLIC_VIDEO_DIR=/srv/public-videos` in the Node server environment and restart the server. In Docker, mount the same directory read-only at that path.
3. Paste the link. A match takes priority over online lookup and shows **Hosted copy**. Playback supports seeking, and **Download MP4** returns the exact hosted bytes. A submitted extraction code always skips the directory. A missing copy uses the normal online flow. To stop serving a file, remove it from the directory.

**Playback and exports**

- When a stream fails, carries a preview flag or falls short of the reported duration, the player tries other qualities and the original. For a clip near 30 seconds with unknown duration it checks for a longer version. If HNN or apisku cannot supply one, the player checks the official public page once for the same video, without a password or session. It requires a unique match and verifies the replacement duration. **Save clip** means the full length could not be verified. A confirmed preview offers **Open on TeraBox**. Full playback requires an accessible full source.
- **Original file** and the individual file buttons download direct originals where available. **Download MP4** fetches the selected streaming version with up to five simultaneous segment requests. It copies the encoded tracks into MP4 without re-encoding. A lower bitrate can produce a smaller file at the same duration. The player shows source size, transferred bytes and final export size separately.
- MP4 export supports complete, unencrypted MPEG-TS and fragmented MP4 playlists including a separate default audio track. It checks the timing of both playlists. For combined MPEG-TS in memory, the browser can save the intact `.ts` file if MP4 would lose tracks. For encrypted streams, byte ranges, discontinuities or unsupported formats, use a direct original if available.
- On HTTPS or localhost in browsers supporting direct writes, open **Large files**. Choose **Save MP4 to disk** for supported streams or **Save TS to disk** for combined MPEG-TS. Both write incrementally with a 32 MiB limit per input segment. Keep the tab open. Pause or resume between segments, or cancel to discard the pending write. If links expire, the player checks the renewed playlist timing and compares the previous segment on each active track. Restart if the media changes.
- Search by name or path, sort by name or size, then select files for a ZIP. **ZIP all originals** includes all direct files, even when a filter is active. Stream-only videos require a separate download. ZIP and in-memory MP4 export each have a 512 MiB input limit. Browser memory needs can be higher during packaging. Without disk streaming, use a smaller quality or the original file for large videos.
- Images, audio and PDFs use preview links. SVGs and archives are download-only. PDF display requires a browser with a PDF viewer.

**Optional private Cloudflare Worker**

The [Worker](cloudflare-worker/terabox-worker.js) shares the direct resolver with Nuxt. Run the following from the repository root using Wrangler v4 and a Cloudflare account you control. The dry run only checks the bundle.

```bash
cd cloudflare-worker
npx wrangler@4 deploy --dry-run
npx wrangler@4 secret put TERABOX_COOKIE
npx wrangler@4 secret put TERABOX_WORKER_TOKEN
npx wrangler@4 deploy
```

Use a long, random token. Set `TERABOX_WORKER_URL` to the deployed HTTPS endpoint and `TERABOX_WORKER_TOKEN` to the same token in Nuxt. Leave the Nuxt `TERABOX_COOKIE` empty to use the Worker first. The Worker authenticates the server and encrypts its session ticket for media requests. A separately operated compatible endpoint must be trusted to receive share links and codes.

**Validation and troubleshooting**

Run the production checks in the local development section. Then install FFmpeg with ffprobe and use Chrome or Chromium with H.264 and AAC support for the browser test.

```bash
# Set CHROME_PATH to an installed Chrome executable or install Chromium
pnpm exec playwright-core install chromium --only-shell
pnpm test:player
```

The tests use local providers and generated media. They cover pasting a share, a genuine short video, a preview, recovery from the public page, a two-hour stream with a simulated clock change and a 224-segment MP4 export. Chromium saves combined, split-audio and fragmented MP4 inputs in memory and through a browser file stream. FFprobe checks the frame count and both track durations. An offline test seeks to the end of a 65-second hosted copy and compares every byte of the download. To verify a deployment, use a public folder and a protected link you own. Confirm a wrong code prompts again, a correct code opens the files, switching quality preserves the position, and the downloaded MP4 has sound through the end. Check the selected ZIP and reopen a bookmark. It should prompt again for the code.

| Symptom | Next check |
| --- | --- |
| 401 or a repeated code prompt | Check the extraction code with the owner. |
| 503 on a protected link | Configure a server session or your private Worker and restart. |
| The player shows a filename and duration but no play button | Only metadata was available. Confirm your provider returns a full stream or original download for that file. For your own public videos you can also host a copy. |
| Hosted copy missing | Check the absolute directory on the running server, file permissions and the exact share identifier including its leading `1`. Use a regular MP4 file. Symbolic links are ignored. |
| 502 or no files | Check the original share, session expiry, provider availability and Worker token. |
| 404 during playback | Reopen the share and check that media requests reach the same server instance. |
| 429 | Wait one minute before retrying. |

### Optional services and configuration

The app uses existing public endpoints where available. TeraBox uses apisku only when you configure an instance with a compatible route. Set a variable to the HTTP base URL of your own instance to use it for that provider. Each service runs separately from Nuxt. See its upstream documentation for its database, service credentials, and startup commands.

| Variable | Service | Base URL |
|---|---|---|
| `COBALT_API_URL` | [Cobalt](https://github.com/imputnet/cobalt) | API root for the Cobalt POST endpoint |
| `INVIDIOUS_API_URL` | [Invidious](https://github.com/iv-org/invidious) | Instance root before `/api/v1` |
| `FXTWITTER_API_URL` | [FxEmbed](https://github.com/FxEmbed/FxEmbed) | API realm, for example `http://127.0.0.1:8787/api` for the local worker |
| `VXTWITTER_API_URL` | [BetterTwitFix](https://github.com/dylanpdx/BetterTwitFix) | API hostname before `/Twitter/status` |
| `APISKU_API_URL` | [apisku](https://github.com/siputzx/apisku) | Instance root before `/api/d` |
| `TRACE_MOE_API_URL` | [trace.moe API](https://github.com/soruly/trace.moe-api) | Instance root before `/me` and `/search` |
| `LRCLIB_API_URL` | [LRCLIB](https://github.com/tranxuanthang/lrclib) | Instance root before `/api/search` |
| `JINA_READER_API_URL` | [Jina Reader](https://github.com/jina-ai/reader) | Reader prefix before the target URL |

Each service runs independently and can be installed from its upstream repository. [Previously bundled revisions](https://github.com/pujahalder34675-creator/rj-terabox/blob/b12130ba42eef56e8536035edfa8563094b6afe2/vendor/MANIFEST.md)

Set `NUXT_PUBLIC_SITE_URL` to the public origin for social previews. The default uses the request origin. The blank credentials in [.env.example](.env.example) apply to optional features. `REMOVE_BG_API_KEY` enables background removal. `GROQ_API_KEY` and `GROQ_API_KEY_BACKUP` support AI design and SlopSpector features. `GEMINI_API_KEY` and `GEMINI_API_KEY_BACKUP` support document conversion, lyric transliteration, and the SlopSpector fallback. `TERABOX_COOKIE` supplies a TeraBox session for authenticated downloads. `COOKIE_JSON` and `NDUS_COOKIE` remain aliases for the legacy batch downloader only.

---

## License and author

This project is licensed under the [PolyForm Noncommercial License 1.0.0 with Anti-AI Clause](LICENSE).
Author website: [heybran.my.id](https://heybran.my.id) | GitHub: [@BranProHengker](https://github.com/BranProHengker)

---

<div align="center">

# Bahasa Indonesia

**Web workspace personal bebas iklan dan zero-telemetry untuk media downloader, desain, dan developer utility.**

[![Nuxt 3](https://img.shields.io/badge/Nuxt_3-00DC82?style=flat&logo=nuxtdotjs&logoColor=white)](https://nuxt.com)
[![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_CSS_v4-06B6D4?style=flat&logo=tailwindcss&logoColor=white)](https://tailwindcss.com)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![100% Client-Side](https://img.shields.io/badge/Privasi-100%25_Client--Side-10B981?style=flat)](https://github.com/pujahalder34675-creator/rj-terabox)
[![Tanpa Iklan](https://img.shields.io/badge/Iklan-Bebas_Adware-black?style=flat)](https://github.com/pujahalder34675-creator/rj-terabox)
[![Lisensi](https://img.shields.io/badge/Lisensi-PolyForm_Noncommercial-blue?style=flat)](LICENSE)

[**Repositori**](https://github.com/pujahalder34675-creator/rj-terabox) • [**Fitur Tersedia**](#fitur-yang-tersedia) • [**Teknologi**](#teknologi) • [**Kredit Open Source**](#kredit-open-source--inspirasi-scraper) • [**Jalankan di Lokal**](#menjalankan-proyek-di-lokal) • [**Panduan Kontribusi**](#panduan-kontribusi) • [**English**](#rj-terabox)

</div>

---

> **Manifesto Bebas Iklan & Anti-SaaS:**  
> Berhenti membayar biaya langganan SaaS bulanan hanya untuk utility harian sederhana, atau terjebak situs downloader penuh iklan pop-up dan pelacak privasi. rj-terabox menyatukan downloader media multi-platform dan puluhan web tool langsung ke dalam satu workspace bersih berbasis client-side.

### Mengapa rj-terabox?

- **Privasi 100% Client-Side**: Hampir seluruh pemrosesan berkas (kompresi gambar, background remover AI, manipulasi PDF, pemotong audio, dan hash data) diproses langsung di browser lokal pengguna via WebAssembly, Web Crypto, dan Canvas API tanpa pernah dikirim ke server.
- **Bebas Iklan & Tanpa Pop-up**: Tampilan antarmuka unboxed yang bersih dan elegan, ramah navigasi keyboard (`Cmd+K`), dan default tema gelap yang nyaman.
- **Suite Analisis Developer & AI**: Deteksi template AI dengan **SlopSpector**, audit keamanan file agent dengan **SkillSpector**, ekstraksi token desain dengan **Design Extractor**, dan editor tipografi dengan **Markdown Studio**.
- **Tanpa Boncos Token AI**: Tidak membebani pengguna atau server dengan kuota API pihak ketiga yang rapuh untuk tool utility inti. Cepat, instan, dan gratis selamanya.

---

## Fitur yang tersedia

### 1. Media downloaders

Semua downloader menggunakan input omnibar terpadu di dashboard dengan auto-detect platform dan stream proxy backend untuk menghindari masalah CORS.

- **TikTok Downloader**: unduh video HD tanpa watermark, audio MP3 terpisah, dan slide foto dalam format ZIP.
- **Instagram Downloader**: unduh Reels, postingan foto tunggal, dan carousel multi-slide langsung di-pack ke ZIP.
- **YouTube Downloader**: unduh video MP4 (resolusi 1080p, 720p, 360p), YouTube Shorts, dan audio MP3.
- **Twitter / X Downloader**: unduh klip video MP4 dan animasi GIF dari cuitan.
- **Spotify Downloader**: ambil metadata lagu, cover art resolusi tinggi (640x640), dan stream audio MP3.
- **SoundCloud Downloader**: unduh lagu, podcast, DJ set, dan artwork asli.
- **Facebook Downloader**: unduh video publik dan Facebook Reels dalam kualitas HD/SD.
- **CapCut Downloader**: unduh video template bersih tanpa watermark atau overlay aplikasi.
- **[Pemutar & Pengunduh TeraBox](#terabox-player)** membuka tautan publik dan terlindungi, menelusuri folder, mendeteksi pratinjau singkat, dan memperbarui tautan saat video diputar. Pilih kualitas, unduh berkas asli satu per satu atau dalam ZIP, dan simpan MP4 beserta audio. Direktori opsional `TERABOX_PUBLIC_VIDEO_DIR` memutar salinan MP4 publik milik Anda sendiri tanpa API. Peramban yang mendukung dapat menjeda dan melanjutkan unduhan MP4 dan TS berukuran besar. Lihat pratinjau gambar, audio dan PDF, bagikan tautan tanpa kode akses, dan simpan penanda di perangkat.

### 2. Gambar dan aset visual

Semua tool di kategori ini diproses langsung di browser menggunakan WebAssembly, Canvas API, atau Web Workers.

- **Image Compressor**: kompresi gambar PNG, JPG, WebP, SVG, AVIF, dan GIF dengan slider pembanding visual (split slider dan side-by-side) sebelum diunduh.
- **Image Format Converter**: konversi massal berkas gambar antar format (PNG, JPG, WebP, AVIF, BMP, dan favicon ICO) dengan unduhan satu berkas ZIP.
- **Background Remover**: hapus latar belakang foto otomatis menggunakan model segmentasi neural berbasis WebAssembly tanpa kirim gambar ke server.
- **Sticker Studio**: buat stiker WhatsApp dan Telegram dengan outline putih otomatis, editor teks caption, dan ekspor WebP 512x512.
- **Anime Scene Search**: cari judul anime, nomor episode, dan timestamp detik dari potongan gambar screenshot via integrasi trace.moe.
- **SVG Optimizer**: bersihkan metadata berlebih dari ekspor Figma atau Illustrator, minify path, dan salin kode komponen untuk Vue 3 atau React.
- **Code to Image Studio**: ubah potongan kode menjadi tangkapan layar bergaya macOS atau Windows dengan syntax highlighting PrismJS dan latar gradien.
- **Device Mockup Studio**: masukkan screenshot aplikasi ke dalam frame iPhone 16 Pro, MacBook M3, atau clay mockup 3D untuk kebutuhan portofolio.
- **QR Code Generator**: buat kode QR kustom dengan pengaturan warna, tingkat koreksi error, penempatan logo, dan ekspor format SVG/PNG.
- **Brat Text Generator**: generator teks bergaya album Brat dari Charli XCX dengan efek blur dan ekspor animasi GIF kata demi kata.
- **PDF Studio**: gabung beberapa PDF, pisah atau ekstrak halaman, dan ubah foto ke dokumen PDF secara lokal via pdf-lib.
- **Video to GIF & Video Resizer**: potong durasi klip video, atur resolusi, ubah FPS, dan konversi ke animasi GIF langsung di browser.
- **Teleprompter Video Studio**: perekam webcam dengan kartu contekan melayang, pengatur tempo, dan pintasan keyboard untuk latihan presentasi.

### 3. Warna dan tipografi

- **Color Palette Generator**: buat kombinasi palet warna harmonis, cek rasio kontras WCAG (AA/AAA), dan ekspor variabel token CSS.
- **Color Converter & Picker**: color picker visual dengan konversi dua arah antara HEX, RGB, CMYK, HSL, HSV, dan matriks shade warna.
- **Font Library**: eksplorasi dan tes ratusan font dari Google Fonts dan DaFont dengan live preview input teks serta unduhan berkas font.
- **Markdown Studio**: editor tipografi markdown live dengan 5 tema estetika, callout GitHub, syntax highlighting Prism, salin rich text langsung ke clipboard, dan ekspor cetak PDF.
- **Open Graph Previewer**: simulator kartu media sosial untuk mengecek tampilan link di Twitter, Discord, WhatsApp, LinkedIn, Facebook, dan Google Search.

### 4. Developer dan keamanan

- **SkillSpector**: alat audit statis AST untuk file SKILL.md agent AI (Antigravity/Claude Code) guna mendeteksi injeksi prompt, kebocoran token rahasia, dan perintah eksekusi berbahaya.
- **SlopSpector**: pemindai kode web untuk mendeteksi artefak template AI slop (v0, Lovable, Bolt), kelebihan buzzword, dan audit token desain bawaan.
- **Link Bypasser & Redirect Tracer**: telusuri rantai pengalihan HTTP lengkap, lewati pemendek URL iklan (seperti linkvertise atau adfly), dan bersihkan parameter pelacak (UTM, igsh).
- **Web Security Header Inspector**: analisis konfigurasi header keamanan HTTP (CSP, HSTS, X-Frame-Options, Permissions-Policy) dengan rekomendasi cuplikan konfigurasi server.
- **Base64 & Hash Studio**: konversi berkas ke Base64 serta hitung hash kriptografi SHA-256 dan SHA-512 menggunakan Web Crypto API asli browser.
- **JSON Studio & Visualizer**: konversi JSON ke tipe TypeScript (`interface`/`type`), Zod Schema, Go Struct, Rust Struct, dan Python (Pydantic), serta eksplorasi data payload via diagram node visual 2D dan tree view interaktif.
- **PairDrop**: transfer berkas peer-to-peer antar perangkat dalam satu jaringan lokal via WebRTC terenkripsi tanpa perantara penyimpanan server.
- **Doc to Markdown**: ekstraksi berkas dokumen dan tangkapan layar menjadi teks terstruktur GitHub Markdown.
- **LRC Lyrics Studio**: generator lirik lagu tersinkronisasi (.lrc) dengan database LRCLIB dan transliterasi romaji otomatis untuk lagu berbahasa Jepang.

---

## Teknologi

- **Framework**: Nuxt 3 (Vue 3 + Nitro Engine)
- **Styling**: Tailwind CSS v4 dengan design tokens
- **Ikon**: Iconoir (`@iconoir/vue`)
- **Pustaka Utama**: VueUse, JSZip, pdf-lib, PrismJS, mediabunny, ofetch
- **Scraper Backend**: Rute server Nitro dengan auto-fallback engine Cobalt

---

## Kredit Open-Source & Inspirasi Scraper

rj-terabox dibangun di atas kontribusi komunitas open-source. Kami memberikan apresiasi dan atribusi penuh kepada proyek-proyek dan engine berikut yang menginspirasi atau mentenagai fitur di dalam platform ini:

| Fitur / Layanan | Proyek / Sumber | Peran & Atribusi |
| :--- | :--- | :--- |
| **Audit Keamanan Skill AI** | [NVIDIA SkillSpector](https://github.com/NVIDIA/SkillSpector) oleh NVIDIA | Arsitektur audit statis AST dan heuristik deteksi ancaman untuk file SKILL.md di SkillSpector. |
| **Fallback Downloader Media** | [Cobalt](https://github.com/imputnet/cobalt) oleh imputnet | Engine auto-fallback pintar untuk resolusi stream YouTube, Instagram, TikTok, Twitter/X, dan SoundCloud. |
| **Engine TikTok & Instagram** | [TikWM](https://www.tikwm.com) & SnapInsta | Resolver API mobile langsung dan unpacker CDN untuk reels video tanpa watermark, audio, dan slide foto. |
| **TeraBox Downloader** | TeraBox ndus Session Resolver | Resolver tautan langsung berkas cloud dan pengelolaan sesi cookie. |
| **LRC Lyrics Studio** | [LRCLIB](https://lrclib.net) | Database lirik tersinkronisasi berbasis komunitas dengan latensi nol baris-demi-baris. |
| **Pencari Adegan Anime** | [trace.moe](https://github.com/soruly/trace.moe) oleh soruly | API reverse search gambar anime untuk identifikasi judul, nomor episode, dan timestamp. |
| **Transfer Berkas P2P** | [PairDrop](https://github.com/schlagmichdoch/pairdrop) / [Snapdrop](https://github.com/RobinLinus/snapdrop) | Arsitektur transfer berkas peer-to-peer WebRTC jaringan lokal tanpa server pusat. |
| **Background Remover** | [@imgly/background-removal](https://github.com/imgly/background-removal-js) | Segmentasi neural AI 100% di browser lokal menggunakan ONNX WebAssembly. |
| **Manipulasi Berkas PDF** | [pdf-lib](https://github.com/Hopding/pdf-lib) oleh Hopding | Penggabungan halaman PDF, ekstraksi, dan konversi foto ke PDF langsung di client. |
| **Optimasi Berkas SVG** | [SVGO](https://github.com/svg/svgo) | Algoritma pembersihan SVG, penyederhanaan path, dan pembersihan metadata. |
| **Audit Desain & Forensik** | [Dembrandt](https://dembrandt.com) & [tasteskill / SlopSpector](https://github.com) | Ekstraksi design token dan aturan heuristik forensik anti-slop. |
| **Katalog Font & Spesimen** | [DaFont](https://www.dafont.com) & [Google Fonts](https://fonts.google.com) | Eksplorasi katalog font dan rendering live specimen untuk Font Library Studio. |
| **Arsip ZIP Sisi Klien** | [JSZip](https://github.com/Stuk/jszip) | Pengarsipan berkas ZIP langsung di memori browser untuk unduhan batch dan slide media. |
| **Ikonografi** | [Iconoir](https://iconoir.com) | Pustaka ikon SVG minimalis open-source (`@iconoir/vue`). |
| **Penyorot Sintaks** | [PrismJS](https://prismjs.com) | Syntax highlighting ringan untuk Markdown Studio dan Code to Image. |

---

## Panduan kontribusi

Proyek ini terbuka untuk umum (open-source). Siapa saja boleh menambahkan tool baru, memperbaiki bug, atau meningkatkan efisiensi scraper yang sudah ada.

Semua penambahan fitur baru akan dicek terlebih dahulu melalui Pull Request (PR) oleh pemilik repositori sebelum di-merge ke branch utama.

### Alur kerja kontribusi:

1. **Fork repositori**
   Buka repositori ini di GitHub dan klik tombol **Fork** di pojok kanan atas ke akun GitHub milikmu.

2. **Clone hasil fork ke lokal**
   ```bash
   git clone https://github.com/<username-kamu>/rj-terabox.git
   cd rj-terabox
   ```

3. **Pasang dependencies**
   ```bash
   npm install
   ```

4. **Buat branch baru**
   Gunakan nama branch deskriptif sesuai fitur atau perbaikan yang dikerjakan:
   ```bash
   git checkout -b feat/nama-tool-baru
   # atau
   git checkout -b fix/perbaikan-scraper-tiktok
   ```

5. **Kembangkan fitur dengan mematuhi aturan proyek**
   Jika kamu menambahkan tool baru, pastikan mendaftarkan tool tersebut di **5 titik sinkronisasi** (baca juga aturan lengkap di `AGENTS.md` dan `DESIGN.md`):
   - **Command palette / search**: tambahkan entri tool di `composables/useSearch.ts`.
   - **Internasionalisasi (i18n)**: tambahkan kamus teks di `composables/useI18n.ts` untuk bahasa Indonesia (`id`) dan bahasa Inggris (`en`).
   - **Navigasi sidebar**: daftarkan rute tool di `components/layout/AppSidebar.vue`.
   - **Ikon**: gunakan `@iconoir/vue` atau daftarkan SVG vektor di `components/ui/BrandIcon.vue` jika itu logo platform pihak ketiga.
   - **Dokumentasi README**: tambahkan ringkasan tool baru ke daftar fitur bahasa Inggris dan bahasa Indonesia di `README.md`.

   **Aturan styling penting:**
   - Gunakan komponen atom dari `components/ui/` (`Button`, `Input`, `Card`, `Badge`). Jangan menulis tag HTML mentah dengan inline class yang tidak konsisten.
   - Patuhi aturan **Anti-Over-Carding**: jangan membungkus setiap elemen kecil, tombol ikon tunggal, atau teks info ke dalam card atau bento box tebal. Gunakan layout unboxed yang bersih.
   - Tool client-side dilarang mengirim data privat pengguna (gambar, teks, PDF) ke server kecuali benar-benar membutuhkan resolver backend.

6. **Verifikasi kode sebelum commit**
   Pastikan tidak ada error TypeScript atau syntax yang rusak:
   ```bash
   npx vue-tsc --noEmit
   ```
   Pastikan perintah di atas menghasilkan exit code 0 tanpa error.

7. **Commit dan push**
   Tulis pesan commit yang singkat dan jelas:
   ```bash
   git add .
   git commit -m "feat: tambah tool nama-tool"
   git push origin feat/nama-tool-baru
   ```

8. **Buka Pull Request (PR)**
   - Masuk ke repositori utama di GitHub: `https://github.com/pujahalder34675-creator/rj-terabox`.
   - Klik **Compare & pull request**.
   - Berikan deskripsi ringkas mengenai apa yang ditambahkan atau diperbaiki, serta screenshot jika ada perubahan visual antarmuka.
   - Tunggu proses review. Jika ada catatan atau masukan penyesuaian, diskusikan di kolom komentar PR. Setelah lolos review, PR akan di-merge ke branch `main`.

---

## Menjalankan proyek di lokal

Gunakan versi Node.js di [.node-version](.node-version) dan pnpm 11.25.0. FFmpeg opsional untuk konversi media di server.

Siapkan salinan sementara untuk instalasi dependensi dan hasil build.

```bash
git clone https://github.com/darksarkar28-boop/tera-rj.git
cd tera-rj

app_dir="$(mktemp -d)"
git archive HEAD -- . ':(exclude)vendor' | tar -x -C "$app_dir"
cd "$app_dir"
cp .env.example .env
pnpm install --frozen-lockfile
pnpm dev
```

Buka `http://localhost:3000`. Untuk memeriksa dan menjalankan build produksi:

```bash
pnpm lint
pnpm typecheck
pnpm build
pnpm test
node --env-file-if-exists=.env .output/server/index.mjs
```

Atur URL layanan yang dihosting sendiri dan kredensial fitur opsional di `.env`. [Konfigurasi layanan](#optional-services-and-configuration)

---

## Lisensi dan pembuat

Proyek ini dilisensikan di bawah [PolyForm Noncommercial License 1.0.0 dengan Klausul Anti-AI](LICENSE).
Situs web pembuat: [heybran.my.id](https://heybran.my.id) | GitHub: [@BranProHengker](https://github.com/BranProHengker)

## Workspace operations · Pengelolaan ruang kerja

The optional authenticated workspace at `/unified/batch-8` uses a Node server, SQLite and explicit credentials. See the [operator guide](docs/engineering/workspace.md) before enabling it. Offline and cloud feature branches have independent acceptance gates.

Ruang kerja opsional di `/unified/batch-8` memakai server Node, SQLite, dan kredensial terverifikasi. Ikuti [panduan operator](docs/engineering/workspace.md) sebelum mengaktifkannya. Setiap fitur harus lulus pengujian integrasi tersendiri.
