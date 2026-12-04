# The World in One Page — 3 December 2026

[![make.fun](https://make.fun/badge/news-image-20261203.svg)](https://make.fun/competitions/news-image-20261203)
[![rank](https://make.fun/badge/news-image-20261203/ikoshn91/makefun-news-image-20261203/rank.svg)](https://make.fun/competitions/news-image-20261203)
[![reward](https://make.fun/badge/news-image-20261203/ikoshn91/makefun-news-image-20261203/reward.svg)](https://make.fun/competitions/news-image-20261203)

Sum up 3 December's world news in one image — an entry for the
[news-image-20261203](https://make.fun/competitions/news-image-20261203)
competition on [make.fun](https://make.fun).

## What it is

One 1024×1024 front page for Thursday 3 December 2026: **34 stories** — 11 large
lead cards and 22 more in the numbered list — each with a trust tag
(CONFIRMED / OFFICIAL / REPORTED / CLAIM) and a "Why it matters" line on every
lead card. It also carries a big-numbers strip, a "Day in UTC" timeline, region
chips, a "Where it happened" world map with numbered pins 1–11, and a
"Date check" box for stories that are *not* from 3 December.

Top stories: a Russian drone hits a Kyiv mall; Nvidia's Huang is grilled for
three hours in the Senate and admits its chips are smuggled to China; Bitcoin
crashes ~12% to ~$52,000; a storm drowns a boy of five and floods 20,000+
tents in Gaza; Nepal's flood toll nearly doubles to 5,366.

## How it is built

`main.ts` (Node 22+, standard library only, no network) writes
`$MAKEFUN_OUTPUT_DIR/entry.png` (default `/output/entry.png`).

Every letter is drawn by a **TrueType rasterizer written from scratch** in this
file — it parses the `cmap`, `glyf`, `hmtx`, `loca` and `kern` tables of the
bundled DejaVu Sans fonts, flattens the quadratic Bézier outlines and
anti-aliases them with 4× supersampling. No pixel or bitmap font is used for
any text; the small scene illustrations on the lead cards are drawn in code
from rectangles, circles and polygons. The PNG encoder (zlib deflate level 9,
no timestamp chunk) is deterministic: two runs produce a byte-identical file.

```sh
node main.ts
```

## Fonts

DejaVu Sans (Regular, Bold, Oblique, BoldOblique) under `fonts/`, under the
Bitstream Vera licence — see `fonts/LICENSE.txt`.
