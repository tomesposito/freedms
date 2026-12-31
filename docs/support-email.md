# Support email forwarding

`support@freedms.co` forwards incoming messages to the operator's existing inbox.
The recipient is a private CloudFormation parameter. The stack handles incoming
mail only. It provides neither a mailbox nor a Gmail send-as configuration.

On November 21, 2026, the deployment test reached the `sent` receipt state.
That test confirmed SES acceptance. Gmail inbox placement was unconfirmed.

## Deployment

The independent `freedms-support-email` stack uses
`infra/support-email.template.json`. It adds the `freedms-support` receipt rule
to the existing active SES rule set in `us-east-1`, without changing that rule
set's other rules or activation. Keep the `ActiveRuleSet` parameter aligned if
the account's active receiving rule set is ever replaced.

For a new stack, supply the Route 53 public hosted zone ID for `Domain` as
`ZoneId` and the approved recipient as `Destination` in a private parameter
file. On updates, use `UsePreviousValue` for both unless intentionally changing
them. Review the change set before execution, especially any MX or receipt
rule changes.

The domain MX record routes inbound mail to
`10 inbound-smtp.us-east-1.amazonaws.com`. Only `support@freedms.co` is accepted
by this rule. `pilot@freedms.co` remains the application's sending address.

SES stores the original email in a private encrypted S3 bucket, scans it for
spam and malware, and invokes the dedicated forwarding Lambda. The outgoing
message is sent from `support@freedms.co` to exactly the configured destination.
The original email is attached as `original.eml`. Its headers never control
the forwarding destination. Treat the message, attachments and links as
untrusted.

Raw messages expire after seven days and forwarding receipts after thirty days.
Failure events stay in the encrypted SQS queue identified by the stack's
`Failures` output for seven days. CloudFormation retains the queue on stack
deletion or replacement. If it is replaced, check the previous queue for
pending events before retiring it. Lambda logs use fixed error codes.
Duplicate events are suppressed. Reconcile ambiguous sends before retrying.

FreeDMS has SES production access in `us-east-1` as of December 31, 2026.
In the sandbox, verify the destination before forwarding. Keep recipient
addresses, credentials and mail contents out of source control. Check the
account's sending status with the following command.

```sh
aws sesv2 get-account --region us-east-1 --query ProductionAccessEnabled
```

## Verification and operations

Run `node --test ops/mail/test-forwarder.cjs` for routing, original-message
preservation, duplicate delivery, loop prevention, quarantine, and ambiguous
failure checks. Validate the CloudFormation template before deploying changes.

When testing delivery, send a synthetic message to `support@freedms.co`. Verify a
matching `raw/` object and `receipts/` object with `state: sent` in the stack's
bucket. SES acceptance of the outbound message does not prove Gmail inbox
placement. Confirm that the recipient sees it, including checking Spam.

Inspect the `Failures` queue and Lambda errors if mail is missing. A failed
spam/malware verdict is quarantined instead of forwarded. Investigate without
printing private email contents or verification tokens. A `claimed` receipt
without a confirmed send must be reconciled before retrying.

See the AWS guides to [SES receiving setup](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-setting-up.html)
and [MX records](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-mx-record.html).
