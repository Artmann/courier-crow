import {
  Body,
  Button,
  Container,
  Head,
  Heading,
  Html,
  Preview,
  Text
} from '@react-email/components'

type WelcomeProps = {
  name: string
  url: string
}

export function Welcome({ name, url }: WelcomeProps) {
  return (
    <Html lang="en">
      <Head />
      <Preview>Your account at Acme is ready</Preview>
      <Body style={{ backgroundColor: '#f6f7f9', fontFamily: 'sans-serif' }}>
        <Container style={{ backgroundColor: '#ffffff', padding: '24px' }}>
          <Heading as="h1">Welcome, {name}</Heading>
          <Text>Your account is ready. Sign in to finish setting it up.</Text>
          <Button
            href={url}
            style={{
              backgroundColor: '#1d4ed8',
              borderRadius: '6px',
              color: '#ffffff',
              padding: '10px 16px'
            }}
          >
            Sign in
          </Button>
        </Container>
      </Body>
    </Html>
  )
}
