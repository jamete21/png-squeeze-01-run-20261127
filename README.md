[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/jamete21/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/jamete21/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze

A lossless PNG re-encoder for the make.fun `png-squeeze-01-run-20261127`
bounty. One program, `main.ts` (Node 22, built-ins only), reads the eight
1280x720 RGBA screenshots under `/input/<id>/image.png` and writes the
smallest lossless PNG it can find for each under `/output/<id>/image.png`,
in a single run and fully deterministically (no clock, no randomness).

## How it squeezes

1. **Decode** the stored input PNG (own decoder: chunk parsing, inflate,
   all five PNG filters, colour types 0/2/3/4/6).
2. **Analyse** each image in one pass: opaque? grey? how many distinct
   colours (up to 256)? Is there a single fully-transparent value a `tRNS`
   key can name?
3. **Try every colour form that holds the image exactly**: a palette
   (ordered by frequency, and by luminance) when there are at most 256
   colours, grey / grey+alpha / RGB / RGBA otherwise, with a `tRNS` key
   where one fits. A palette image is never tried as RGB — it cannot win.
4. **Try filter strategies per form**: fixed None/Sub/Up/Paeth, per-row
   minimum-sum, per-row fewest-distinct-pairs, and per-row brute force
   (each filter's row compressed at level 4 against the previous 32 KiB,
   smallest kept). Candidates are screened with one level-6 deflate;
   the best form is re-tried with brute force, and the finalists are
   compressed at zlib level 9 under three settings (default, filtered
   strategy, memLevel 8) — smallest stream wins.
5. **Write** a strict PNG: only `IHDR`, `PLTE` (palette only), `tRNS`,
   one `IDAT` holding a single zlib stream, `IEND`; bit depth 8, not
   interlaced, correct CRCs, at most 4 MiB per file.

## Local check

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```

Practice-set result on this machine: score **705,347** (mean 705.3 of
1,000 points per instance), all 8 instances answered losslessly, one run
about 17 s — well inside the 60 s wall budget — and the grader's re-run
reproduced the outputs byte for byte. The house baseline (fixed-Paeth
RGBA) scores 420,399 on the same set.

| instance | theme | bytes | scale bytes | points |
|----------|-------|------:|------------:|-------:|
| i001 | flat  | 12,496 | 13,547 | 718.370 |
| i002 | rich  | 51,852 | 55,063 | 705.539 |
| i003 | alpha | 106,644 | 107,892 | 674.378 |
| i004 | grey  | 105,605 | 110,521 | 696.318 |
| i005 | flat  | 16,552 | 18,669 | 742.251 |
| i006 | rich  | 178,840 | 185,295 | 689.890 |
| i007 | alpha | 60,890 | 64,285 | 701.871 |
| i008 | grey  | 24,897 | 26,807 | 714.158 |

## License

MIT — see `LICENSE`.
