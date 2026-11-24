import { expect, test } from 'bun:test'

import { MailClientError, renderTemplate } from './mail-client'

test('a React template without the renderer installed says what to install', async () => {
  const missing = () =>
    Promise.reject(new Error("Cannot find package '@react-email/render'"))

  expect(
    await renderTemplate({ key: null, props: {}, type: () => null }, missing).catch(
      (error: unknown) => error
    )
  ).toEqual(
    new MailClientError(
      'Install @react-email/render to send React templates, or pass html and text.'
    )
  )
})
