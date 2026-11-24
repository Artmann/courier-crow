// The alignment of the placeholder highlights, bundled for the browser test
// with Bun's bundler (see the test:browser script), so it runs against a real
// layout with a real scrollbar.
import { alignBackdrop } from '../src/threads/backdrop-alignment'

Object.assign(window, { alignBackdrop })
