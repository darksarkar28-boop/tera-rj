# Vendored source snapshots

The root Nuxt app uses HTTP for the optional services. See the root README for endpoint configuration.
Each service manages its own dependencies using its upstream instructions.

| Directory | Source | Commit | Tag | Role |
|---|---|---|---|---|
| [cobalt](cobalt/) | [imputnet/cobalt](https://github.com/imputnet/cobalt) | [`a636575b09de1fc55d9b8cd98cac88f5f2f16b42`](https://github.com/imputnet/cobalt/commit/a636575b09de1fc55d9b8cd98cac88f5f2f16b42) | — | Media download fallback API |
| [invidious](invidious/) | [iv-org/invidious](https://github.com/iv-org/invidious) | [`6660fd4f5744ce7768fddfc4920a4dd3c08d5fdd`](https://github.com/iv-org/invidious/commit/6660fd4f5744ce7768fddfc4920a4dd3c08d5fdd) | — | YouTube fallback API |
| [FxEmbed](FxEmbed/) | [FxEmbed/FxEmbed](https://github.com/FxEmbed/FxEmbed) | [`935212d2b67935ca8ca7457f4ceaa308db94698c`](https://github.com/FxEmbed/FxEmbed/commit/935212d2b67935ca8ca7457f4ceaa308db94698c) | — | FxTwitter API |
| [BetterTwitFix](BetterTwitFix/) | [dylanpdx/BetterTwitFix](https://github.com/dylanpdx/BetterTwitFix) | [`e08ef3c389feded7a10159657676fcbfbc565d10`](https://github.com/dylanpdx/BetterTwitFix/commit/e08ef3c389feded7a10159657676fcbfbc565d10) | — | vxTwitter API |
| [apisku](apisku/) | [siputzx/apisku](https://github.com/siputzx/apisku) | [`82a4a0da7bdaa5607523d897ae42a93e517905f2`](https://github.com/siputzx/apisku/commit/82a4a0da7bdaa5607523d897ae42a93e517905f2) | — | Media download API |
| [trace.moe-api](trace.moe-api/) | [soruly/trace.moe-api](https://github.com/soruly/trace.moe-api) | [`802bf05eee4ae8705ec648ffd14e16a74154f190`](https://github.com/soruly/trace.moe-api/commit/802bf05eee4ae8705ec648ffd14e16a74154f190) | — | Anime scene search API |
| [lrclib](lrclib/) | [tranxuanthang/lrclib](https://github.com/tranxuanthang/lrclib) | [`ffdfed4dd8288f9065f5562508c13705cbe0436c`](https://github.com/tranxuanthang/lrclib/commit/ffdfed4dd8288f9065f5562508c13705cbe0436c) | — | Lyrics API |
| [reader](reader/) | [jina-ai/reader](https://github.com/jina-ai/reader) | [`a9c8d46c1e4f8a2f4a4fe19e0f154c115d2aa974`](https://github.com/jina-ai/reader/commit/a9c8d46c1e4f8a2f4a4fe19e0f154c115d2aa974) | — | HTML fetch fallback API |
| [yt-dlp](yt-dlp/) | [yt-dlp/yt-dlp](https://github.com/yt-dlp/yt-dlp) | [`3a08beaf031ab68f966401ead017ac81fe8486cf`](https://github.com/yt-dlp/yt-dlp/commit/3a08beaf031ab68f966401ead017ac81fe8486cf) | `2026.08.19` | Source for the existing release executable |

The snapshots exclude Git metadata. Invidious references its separate `iv-org/mocks` test data at `3dee503b6b14d79a594f329154c3bcddd589413a`. That test submodule is outside these nine source snapshots.

The `yt-dlp` release matches the executable shipped at `bin/yt-dlp`.
The apisku revision has no upstream LICENSE or NOTICE file.

The vendored Shahid extractor takes its API and signing credentials from the environment. Set `YTDLP_SHAHID_API_KEY`, `YTDLP_SHAHID_AWS_ACCESS_KEY_ID`, and `YTDLP_SHAHID_AWS_SECRET_ACCESS_KEY` when running that optional extractor from source.

The optional apisku Pinterest Lens endpoint reads `APISKU_PINTEREST_ACCESS_TOKEN` and an optional `APISKU_PINTEREST_COOKIE` from its service environment.
