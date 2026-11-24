// The production sanitiser, bundled for the browser test with Bun's bundler
// (see the test:browser script). It runs with the browser's own DOMParser and
// DOMPurify, not with the jsdom stand-ins of the unit tests.
import { prepareMailHtml } from '../src/threads/prepare-mail-html'

Object.assign(window, { prepareMailHtml })
