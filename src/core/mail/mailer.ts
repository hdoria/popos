// Who sends an email, behind one interface: the SMTP server the operator set
// (smtp.ts) or, in tests, whatever they put in its place.
export interface Mail {
  subject: string;
  text: string;
  to: string;
}

export interface Mailer {
  close: () => void;
  // Rejects with MailRefusedError when trying again would not help.
  send: (mail: Mail) => Promise<void>;
}

export class MailRefusedError extends Error {
  override name = "MailRefusedError";
}
