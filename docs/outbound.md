# Reviewing pilot invitations

Run from the repository root with a JSON file reviewed by Tom. Keep the batch and the store private and outside Git. Always use the same store directory across batches. It holds all opt-outs and the lifetime contact history. Back it up with the other operator records.

```json
{
  "batchId": "m-20261228-freedms-outbound-001",
  "rows": [
    {
      "dealerName": "Example Motors",
      "contactName": "Pat",
      "email": "pat@example.org",
      "state": "OH",
      "licenseDate": "2026-12-01",
      "sourceUrl": "https://example.org/contact"
    }
  ]
}
```

Omit `contactName` if unknown. Set `OUTBOUND_POSTAL_ADDRESS` to the physical mailing address on one line and `OUTBOUND_MAIL_FROM` to the dedicated reply mailbox on `invites.freedms.co`. The public signup site defaults to `https://freedms.co`. Override it only with an HTTPS origin hosting the same form via `OUTBOUND_APP_BASE_URL`.

```sh
export OUTBOUND_STORE_DIR="$HOME/.freedms/outbound"
node --import tsx scripts/outbound.ts review /private/batch.json
```

Leave `OUTBOUND_SEND_ENABLED` unset or set it to `false`. This build cannot send. The limit is 50 input rows before filtering. Set `OUTBOUND_BATCH_CAP` to a smaller positive integer to lower it.

Read the complete messages in `<batchId>.txt` and check the counts and row reasons in `history.json`. Only the review contains raw tokens. The log counts each dry-run render as a contact. A batch ID can be used once. The same dealer name or address gets at most one invite per batch and each address gets at most two across all batches. Pilot request attribution remains empty until the public form supports it.

## Recording opt-outs

Process unsubscribe replies before the next review. Use the address that received the invitation. In a dry run, simulate the reply with the same command. These commands need only the store directory.

```sh
node --import tsx scripts/outbound.ts unsubscribe pat@example.org
node --import tsx scripts/outbound.ts suppress sam@example.org hard-bounce
node --import tsx scripts/outbound.ts suppress lee@example.org complaint
node --import tsx scripts/outbound.ts suppress jo@example.org manual
```

If the operator process is interrupted, check for a running review or suppression update before removing a stale empty `.lock` directory. Check history before retrying. The log is saved before the review is published, so an interrupted run may have counted contacts already.
