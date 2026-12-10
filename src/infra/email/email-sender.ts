import { EMAIL_FROM_ADDRESS, RESEND_API_KEY } from "@/configuration";

export type OutgoingEmail = { fromName: string; to: string[]; cc?: string[]; replyTo?: string; subject: string; html: string; text: string };
export type SendResult = { ok: true; providerId: string } | { ok: false; error: string };

export interface EmailSender {
  /** False when no provider is configured: nothing can be delivered. */
  readonly configured: boolean;
  readonly fromAddress: string | null;
  send(email: OutgoingEmail): Promise<SendResult>;
}

/** Resend over plain HTTP. The sending domain must be verified in Resend and match EMAIL_FROM_ADDRESS. */
export function createResendSender(apiKey: string | undefined, fromAddress: string | undefined): EmailSender {
  const configured = Boolean(apiKey && fromAddress);
  return {
    configured,
    fromAddress: fromAddress ?? null,
    async send(email) {
      if (!configured) return { ok: false, error: "Email isn't set up on this server yet" };
      try {
        const response = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: `${email.fromName.replace(/[<>"\r\n]/g, "")} <${fromAddress}>`,
            to: email.to,
            ...(email.cc?.length ? { cc: email.cc } : {}),
            ...(email.replyTo ? { reply_to: email.replyTo } : {}),
            subject: email.subject,
            html: email.html,
            text: email.text
          })
        });
        const body = (await response.json().catch(() => ({}))) as { id?: string; message?: string };
        if (!response.ok || !body.id) return { ok: false, error: body.message ?? `The email provider answered ${response.status}` };
        return { ok: true, providerId: body.id };
      } catch {
        return { ok: false, error: "Could not reach the email provider" };
      }
    }
  };
}

let sender: EmailSender = createResendSender(RESEND_API_KEY, EMAIL_FROM_ADDRESS);

export const getEmailSender = (): EmailSender => sender;
/** Tests swap in a fake so nothing is ever sent. */
export const setEmailSenderForTests = (next: EmailSender | null): void => {
  sender = next ?? createResendSender(RESEND_API_KEY, EMAIL_FROM_ADDRESS);
};
