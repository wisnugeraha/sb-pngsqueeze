[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/wisnugeraha/sb-pngsqueeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/wisnugeraha/sb-pngsqueeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# sb-pngsqueeze

Lossless PNG re-encoder for the make.fun `png-squeeze-01` bounty: given a
stored RGBA screenshot (1280x720), rewrite it as the smallest possible
lossless PNG (every pixel's R, G, B and A decode exactly).

How it works (`main.ts`, run as `node main.ts`, Node 22, no dependencies):

1. **Decode** the input PNG (own decoder; accepts the checker's subset).
2. **Reduce the colour form**: palette (<= 256 colours, count and luminance
   orders), grey / grey+alpha, RGB / RGBA, or a single transparent key via
   `tRNS` — whichever screens smallest.
3. **Choose PNG filters per row**: fixed filters, minimum-sum, fewest-pairs,
   and brute force (each row's five filters weighed by a real deflate of the
   row with 32 KiB of preceding context). Every candidate is screened with
   zlib level 6.
4. **Encode the winner with an optimal-parsing deflate** written from
   scratch (hash-chain LZ77 with lazy on-demand matching, dynamic-programming
   segmentation over match candidates, iterative dynamic Huffman, 8 cost-model
   iterations), falling back to zlib level 9 when that is smaller. Work is
   budgeted by data size, never by the clock, so two runs write identical
   bytes.

Practice-set result (kit scorer): **724,396** points vs the house baseline
fixed-paeth 1.0.0 at 420,399; all 8 instances exact, deterministic.

Attribution: the PNG codec, filter and colour-form screen pieces are adapted
from the competition kit's own MIT-licensed code (make.fun's
`program/generator/subject/png.mjs` and `scale.mjs`, and the `fixed-paeth`
baseline derived from pngjs 7.0.0, MIT). The deflate encoder is original.
