import { GlobalRegistrator } from '@happy-dom/global-registrator'

// Iframe loading is on so that rendering an iframe does not log an error.
// Only srcdoc frames are rendered, so nothing reaches the network.
GlobalRegistrator.register({
  settings: { enableIframePageLoading: true },
  url: 'http://localhost:3000/'
})

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
