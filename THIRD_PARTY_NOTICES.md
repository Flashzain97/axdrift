# Third-party notices

Axdrift's own code is released under the [MIT License](LICENSE). The npm archive lists the following runtime dependencies. npm installs them separately, with their own licenses. The archive contains no browser binaries, vendored libraries, historical builds or customer previews.

| npm package | Version | License | Use |
| --- | --- | --- | --- |
| [axe-core](https://github.com/dequelabs/axe-core/tree/v4.14.1) | 4.14.1 | [MPL-2.0](https://www.mozilla.org/MPL/2.0/) | Optional checks enabled by `--with-axe` |
| [playwright-core](https://github.com/microsoft/playwright/tree/v1.66.0) | 1.66.0 | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) | Chromium automation |
| [pngjs](https://github.com/pngjs/pngjs) | 7.0.0 | MIT | Reading and writing focus crops |

## axe-core

Copyright (c) 2015–2026 Deque Systems, Inc. Axdrift loads the installed, unmodified `axe.min.js` when requested. The corresponding [source code for version 4.14.1](https://github.com/dequelabs/axe-core/tree/c3f48c6357ceafa6677492091adbf89a72cad527) is available under MPL 2.0. See `axe-core/LICENSE` and `axe-core/LICENSE-3RD-PARTY.txt` in the installed dependency for the license text and additional attributions.

## Playwright

The installed package contains `playwright-core/LICENSE`, `playwright-core/NOTICE` and `playwright-core/ThirdPartyNotices.txt`. The upstream NOTICE reads

> Playwright
>
> Copyright (c) Microsoft Corporation
>
> This software contains code derived from the Puppeteer project (https://github.com/puppeteer/puppeteer),
> available under the Apache 2.0 license (https://github.com/puppeteer/puppeteer/blob/master/LICENSE).

## pngjs

Original work copyright (c) 2015 Luke Page & Original Contributors. Derived work copyright (c) 2012 Kuba Niegowski. The complete MIT text is in `pngjs/LICENSE`.

## Browser

Supply a trusted Chromium-based browser separately. Its own distribution terms apply. If you redistribute dependencies or a browser with a derived package, retain the applicable license texts and notices and check the obligations of that distribution.
