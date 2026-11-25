// @couriercrow/client/react: the same client, with React Email templates as
// well as html and text. It imports @react-email/render, so an app that uses
// this entry installs @react-email/render and react. The base entry never
// imports them.

import { render } from '@react-email/render'

import { createMailClientWith } from './mail-client'
import type { HtmlContent, MailClient, MailClientOptions, RenderContent } from './mail-client'

export * from './index'

// A React element, as far as the client needs to know one. Typed by shape,
// so the client's declarations need no React types.
export interface TemplateElement {
  key: unknown
  props: unknown
  type: unknown
}

// A message or a step holds html and text, or a template.
export type TemplateContent = HtmlContent | { template: TemplateElement }

function templateNameOf(template: TemplateElement): string | undefined {
  const type = template.type

  if (typeof type !== 'function') {
    return undefined
  }

  const named = type as { displayName?: unknown; name?: unknown }
  const name =
    typeof named.displayName === 'string' && named.displayName !== ''
      ? named.displayName
      : named.name

  return typeof name === 'string' && name !== '' ? name : undefined
}

const renderTemplate: RenderContent<TemplateContent> = async (content) => {
  if (!('template' in content)) {
    return { html: content.html, text: content.text }
  }

  // A React element by shape; the renderer takes it as one.
  const node = content.template as Parameters<typeof render>[0]
  const templateName = templateNameOf(content.template)

  return {
    html: await render(node),
    text: await render(node, { plainText: true }),
    ...(templateName === undefined ? {} : { templateName })
  }
}

// A client that takes React Email templates as well as html and text.
export function createMailClient(options: MailClientOptions): MailClient<TemplateContent> {
  return createMailClientWith(options, renderTemplate)
}
