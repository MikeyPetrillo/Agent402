# src/data — committed open datasets

## countries.json

A trimmed derivative of the **world-countries** dataset
(https://github.com/mledoze/countries, npm `world-countries@5.1.0`), which is
made available under the **Open Database License (ODbL) v1.0**
(https://opendatacommons.org/licenses/odbl/1-0/). Per the ODbL, this derived
database is likewise available under ODbL v1.0, and this notice serves as
attribution: country data © the world-countries contributors.

Timezone lists per country are joined in from the moment-timezone meta map
(npm `moment-timezone@0.6.2`, MIT license; the underlying IANA tz database is
public domain).

Regenerate with `node scripts/build-countries-data.js` (fetches the pinned
upstream versions and rewrites this file's sibling `countries.json`).

## find-word-vectors.bin

A reduced derivative of **minishlab/potion-base-4M**
(https://huggingface.co/minishlab/potion-base-4M, revision
`9b3cff412d30be9ae8603fe10224c224f3401869`), published under the MIT License:
the word pieces written in a-z and 0-9, each vector stored in 8-bit integers.
Rebuild it with `node scripts/build-find-vectors.js <dir>`, which checks the
digests of the two upstream files. Upstream's license:

> MIT License
>
> Copyright (c) 2024 Thomas van Dongen
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## find-phrases (src/find-phrases.js)

Written for this repository; covered by the repository's own license.
