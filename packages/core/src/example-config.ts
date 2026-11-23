import { defineMail } from './config'

export const exampleConfig = defineMail({
  app: { hostname: 'mail.acme.dev' },
  domains: {
    'acme.dev': {
      mailboxes: {
        billing: { people: ['chris'] },
        hello: { people: ['chris', 'sam'] }
      }
    }
  },
  people: {
    chris: { email: 'chris@example.com', name: 'Chris' },
    sam: { email: 'sam@example.com', name: 'Sam' }
  }
})
