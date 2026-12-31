# Support email forwarding

Deployed November 21, 2026. A synthetic message sent through the public address
was received by SES and its forwarding receipt reached `sent`. Gmail inbox
placement still needs recipient confirmation. All five local forwarding tests
passed and CloudFormation reported `CREATE_COMPLETE`.

`support@freedms.co` forwards incoming messages to the operator's existing inbox.
This is an inbound forwarding address, not an interactive mailbox or a Gmail
send-as configuration. The recipient is a private CloudFormation parameter.

## Deployment

The independent `freedms-support-email` stack uses
`infra/support-email.template.json`. It adds the `freedms-support` receipt rule
to the existing active SES rule set in `us-east-1`, without changing that rule
set's other rules or activation. Keep the `ActiveRuleSet` parameter aligned if
the account's active receiving rule set is ever replaced.

The domain MX record routes inbound mail to
`10 inbound-smtp.us-east-1.amazonaws.com`. Only `support@freedms.co` is accepted
by this rule. `pilot@freedms.co` remains the application's sending address.

SES stores the original email in a private encrypted S3 bucket, scans it for
spam and malware, and invokes the dedicated forwarding Lambda. The outgoing
message is sent from `support@freedms.co` to exactly the configured destination.
The original email is attached as `original.eml`; its untrusted headers never
control the forwarding destination. Open that attachment to read the sender's
message, verification code, or sign-in link. Replies from Gmail are not
configured to originate as `support@freedms.co`.

Raw messages expire after seven days; forwarding receipts after thirty days.
Failure events go to the encrypted SQS queue reported by the stack's `Failures`
output and are retained for seven days. Lambda logs contain fixed error codes,
not message bodies. Duplicate events are not forwarded twice; ambiguous send
failures require operator reconciliation rather than automatic resend.

SES is currently in its sending sandbox. The forwarding destination is a
verified SES identity, so this route works without production sending access.
Changing the destination requires verifying the new destination in `us-east-1`
first and updating the stack's `Destination` parameter. No credentials or mail
contents belong in source control.

## Verification and operations

Run `node --test ops/mail/test-forwarder.cjs` for routing, original-message
preservation, duplicate delivery, loop prevention, quarantine, and ambiguous
failure checks. Validate the CloudFormation template before deploying changes.

After deployment, send a synthetic message to `support@freedms.co`. Verify a
matching `raw/` object and `receipts/` object with `state: sent` in the stack's
bucket. SES acceptance of the outbound message does not prove Gmail inbox
placement; confirm that the recipient sees it, including checking Spam.

Inspect the `Failures` queue and Lambda errors if mail is missing. A failed
spam/malware verdict is quarantined instead of forwarded. Investigate without
printing private email contents or verification tokens. A `claimed` receipt
without a confirmed send must be reconciled before retrying.

AWS references: [SES receiving setup](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-setting-up.html)
and [MX records](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-mx-record.html).
