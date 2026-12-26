// @couriercrow/client: send mail as html and text. For React Email templates,
// import from @couriercrow/client/react instead.
export { createMailClient, MailClientError } from './mail-client'
export type {
  DeliveryProblem,
  EnrollResult,
  HtmlContent,
  MailClient,
  MailClientOptions,
  MailMessage,
  MessageBase,
  SendResult,
  SeriesEnrollment,
  SeriesStep,
  StoredEnrollment,
  StoredEnrollmentStep,
  StoredMessage,
  UnknownOutcome
} from './mail-client'
