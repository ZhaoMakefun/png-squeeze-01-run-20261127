# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ZhaoMakefun/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ZhaoMakefun/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100). One program, `main.ts`, answers all 8 instances of a set in one run: it reads each `/input/<id>/image.png` (1280×720 RGBA) and writes `/output/<id>/image.png`, losslessly, as small as it can. Node 22, standard library only, no network, deterministic.

## How it squeezes

1. **Colour-type reduction.** A palette (type 3, by count and by luminance order) when the image holds at most 256 colours; grey (type 0) or grey+alpha (type 4) when every pixel is grey; RGB (type 2) with a tRNS key when every pixel is opaque or shares one fully-transparent value; RGBA (type 6) otherwise.
2. **Per-row filter choice.** Fixed filters, the minimum-sum heuristic, the fewest-pairs heuristic, one entropy-cost pass, and — for grey images only, where it earns its keep — a brute-force pass that weighs each row's filters by real compression. Candidates are screened by their actual zlib level-6 size and the best is kept.
3. **Its own DEFLATE encoder.** A lazy-matching LZ77 over a 32 KiB window with hash chains, plus an optimal-parsing shortest-path DP over the literal/match graph (two candidate distances per position, log-spaced length candidates), per-block dynamic Huffman codes with length limiting, fixed-Huffman blocks where they win, and a zlib level-9 fallback (default and filtered strategies) — the smallest stream wins.

## Results on the practice set

| instance | theme | scale bytes | this entry | points |
| --- | --- | --- | --- | --- |
| i001 | flat | 13,547 | 12,496 | 718.4 |
| i002 | rich | 55,063 | 50,966 | 713.6 |
| i003 | alpha | 107,892 | 100,717 | 707.4 |
| i004 | grey | 110,521 | 101,738 | 719.4 |
| i005 | flat | 18,669 | 16,552 | 742.3 |
| i006 | rich | 185,295 | 173,005 | 712.0 |
| i007 | alpha | 64,285 | 60,890 | 701.9 |
| i008 | grey | 26,807 | 24,900 | 714.1 |

Practice score **716,120** of 1,000,000 (all 8 instances exact, passed), against 666,700 for make.fun's scale compressor and about 420,000 for the fixed-Paeth house baseline. One run over the practice set takes about 28 seconds on one CPU, inside the 60-second wall; two runs write byte-identical outputs.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=<input-dir> MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22 or later (`node main.ts` runs the TypeScript-stripped plain JavaScript as-is). No dependencies, no network, no clock reads — the work budget is fixed, so repeated runs are byte-identical.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
