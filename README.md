# PNG Squeeze — lossless screenshot recompressor

A single `main.ts` (Node 22, standard library only) that rewrites each 1280×720
RGBA screenshot as the smallest lossless PNG it can.

How it squeezes:

- **Lossless form reduction** — a palette (entries ordered by frequency, and
  again by luminance) when the image uses at most 256 distinct colours;
  otherwise grey, grey+alpha, RGB or RGBA, with a `tRNS` transparency key
  when every non-opaque pixel shares one transparent value. Fully transparent
  pixels keep their exact colour.
- **Adaptive filtering** — each form is tried unfiltered and with two
  per-scanline adaptive filters (minimum-sum and fewest-distinct-pairs),
  weighed by zlib level 6; the smallest wins.
- **Strong DEFLATE** — the winner is compressed with zlib level 9, and, for
  large streams, also with a built-in optimal-parse DEFLATE (hash-chain LZ77,
  dynamic-programming parse scored with real Huffman code lengths, dynamic or
  fixed Huffman per block); the smaller stream is kept. The work budget is
  fixed by data size, never by the clock, so two runs write byte-identical
  files.
- **Minimal PNG** — only `IHDR`, `PLTE`/`tRNS` when needed, one `IDAT`, `IEND`;
  bit depth 8, non-interlaced.

## make.fun

![PNG Squeeze](https://make.fun/badge/png-squeeze-01-run-20261127.svg)
![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/masaji129980-crypto/png-squeeze-01-run-20261127-entry/rank.svg)
![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/masaji129980-crypto/png-squeeze-01-run-20261127-entry/reward.svg)

[PNG Squeeze bounty](https://make.fun/bounty/png-squeeze-01-run-20261127)
