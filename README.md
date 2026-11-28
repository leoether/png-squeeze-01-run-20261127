# png-squeeze-01-run-20261127

A lossless PNG recompressor for the make.fun competition
[png-squeeze-01-run-20261127](https://make.fun/competitions/png-squeeze-01-run-20261127):
it reads each 1280x720 screenshot under the input directory and writes the
same image back as a PNG in as few bytes as it can, every pixel's red, green,
blue and alpha decoding exactly as they were.

[![Competition](https://make.fun/api/competitions/png-squeeze-01-run-20261127/badge.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/api/competitions/png-squeeze-01-run-20261127/rank.svg?repo=leoether/png-squeeze-01-run-20261127)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/api/competitions/png-squeeze-01-run-20261127/reward.svg?repo=leoether/png-squeeze-01-run-20261127)](https://make.fun/competitions/png-squeeze-01-run-20261127)

Competition page: https://make.fun/competitions/png-squeeze-01-run-20261127

## How it works

For each screenshot the program studies the image first: whether every pixel
is opaque, whether every pixel is grey, and how many distinct colours it
holds. It then screens every lossless form that can hold the image exactly:

- a palette form (colour type 3, with a tRNS chunk when the image has
  transparency) when the image holds at most 256 colours, under two palette
  orderings (most used first, and darkest first, transparent entries first so
  tRNS stays short);
- grey (type 0), grey keyed by a tRNS chunk, or grey and alpha (type 4) for
  grey images;
- RGB (type 2), RGB keyed by a tRNS chunk, or RGBA (type 6) for the rest,
  where a tRNS key is used only when one fully transparent value exists that
  no opaque pixel shares.

Each form's rows are filtered several ways: one fixed filter for every row,
per-row minimum-signed-sum, per-row fewest-distinct-pairs, and a per-row brute
force that weighs each filter by the deflate size of the row after the 32 KiB
written before it. Candidates are screened with zlib at level 6, the best
data is deflated at level 9 under several settings (and the runner-up at
level 9 too), and the smallest complete file wins. Only the chunks IHDR,
PLTE, tRNS, IDAT and IEND are written, at bit depth 8, never interlaced, with
the IDAT data as one zlib stream.

Every choice is decided by the image bytes alone, never by the clock, so two
runs write byte-identical answers. The program uses only Node's built-in
modules and needs nothing installed.

## Running it

```
node main.ts
```

reads instances from `/input/<id>/image.png` and writes answers to
`/output/<id>/image.png`. Set `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR`
to use other directories.

## Practice set result

Measured with the kit's own scorer on the kit's practice set:

- this entry: 705,452 points, 557,542 answer bytes in total, about 19 s of
  wall time for the set of 8 on one core;
- the house baseline fixed-paeth 1.0.0 on the same set: 420,399 points,
  708,151 answer bytes.

## License

MIT, see [LICENSE](LICENSE).
