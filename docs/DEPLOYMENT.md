# Invite-only pilot deployment

The pilot uses Node 24 Lambda, API Gateway HTTP API, DynamoDB, Cognito, private
S3 buckets, and CloudFront. Deploy `infra/template.yaml` in `us-east-1`.
The apex serves the marketing site from `site/`; `app.<RootDomain>` serves the
invite-only application. Both use the same private S3 bucket and CloudFront Free
subscription. The application frontend uses `/api`; CloudFront
removes that prefix and adds a private origin header. Lambda rejects direct
origin traffic without that credential. API responses are never cached.

The same distribution redirects HTTPS `www.<RootDomain>` GET and HEAD requests
to the apex with a 301, preserving the path and query values. HTTP first upgrades
to HTTPS. For an existing pilot, update the certificate, aliases and viewer
function first. Verify that ACM issued the certificate for all three names and
CloudFront finished deploying before publishing the `www` CNAME in `SiteDns`.
Check a guide URL with repeated query parameters and both existing hosts.
Keep the previous certificate until rollback checks are complete. Review unused
retained certificates after the rollback window.

The pilot launched at `https://app.freedms.co/` on October 25, 2026. The marketing
site is published at `https://freedms.co/`. CloudFormation completed successfully and the CloudFront Free
subscription was verified active with this distribution, WAF, and DNS zone.
The release passed 292 automated tests plus live checks of password change,
required authenticator enrollment, authenticated access, tenant isolation, buyer
sharing, document upload/download, S3 version recovery, and database backup/restore.
Temporary verification accounts, records, objects, and restore resources were
removed before creating the administrator and fictional demo workspace.

## Access model

Only the operator creates Cognito identities. Self-registration is disabled.
The first administrator is provisioned directly; additional users receive an
operator-created account and a single-use dealership invitation. Acceptance
requires a verified Cognito ID token with the invitation's email and immutable
tenant ID. Membership uses the Cognito subject, never a generated local identity.
The operator verifies the recipient before creating an account and shares the
initial password privately. The CLI suppresses invitation emails. Cognito requires
a new password and authenticator enrollment on first sign-in.

Admins can change roles and deactivate/reactivate members in Users. Every API
request checks active membership, so deactivation blocks existing sessions.
Adding identities and recovering authenticators remain operator responsibilities.
Hosted account screens do not expose the independent local-development MFA system.

## Access-request email

Set `MailFrom` to a verified SES sender address in the deployment region and
`AccessRequestNotifyTo` to your operator inbox. These parameters supply `MAIL_FROM`
and `ACCESS_REQUEST_NOTIFY_TO` to the API. Both default to empty. With either value
unset, submissions are still stored and no email is attempted.

SES starts in the sandbox, where recipients must also be verified. Verifying your
own operator inbox is enough for the pilot. Request SES production access when
you want to send to unverified recipients; filing that request is an operator step.
Only new requests trigger email; repeat submissions update the stored record.
Mail failures leave the saved request intact for the operator readout.

The root domain's DMARC record starts at `p=none`, with aggregate reports sent to
`support@<RootDomain>`. This collects evidence without requesting quarantine or
rejection. Confirm the support mailbox receives reports and review sender
alignment before a separately approved enforcement change.

The template manages the root SES identity and the MX and SPF records for its
custom MAIL FROM domain, `mail.<RootDomain>`. This gives SPF relaxed DMARC
alignment with the root domain. If MX validation fails, SES falls back to
`amazonses.com` and alignment depends on DKIM.

For the live pilot, Tom first imports the existing verified identity into the
stack as `SesDomainIdentity` in a separate CloudFormation import using its
current settings, without the new MAIL FROM configuration or DNS records.
Then deploy the updated template and confirm SES shows `mail.freedms.co` as
active. DKIM DNS remains operator-managed. Keep existing CNAMEs, publish any
missing ones shown by SES and verify signing. Bounce and complaint forwarding
stays enabled. Watch for changes in delivery feedback and check the first
DMARC reports for SPF alignment (#226).

## Pilot request inbox

Set `PilotOperatorSubject` to the operator's immutable Cognito subject and
`PilotOperatorTenantId` to their workspace ID. Both default to empty, which
disables the inbox. An active administrator membership in that exact workspace
is required on every request; dealership administrators do not receive access
to the global queue. Do not use an email address or a client-supplied role as
the operator identity.

The configured operator sees **Pilot requests** in the sidebar. The inbox lists
pending and handled requests with contact details and messages. **Mark handled**
uses the displayed record version so a newer submission cannot be silently
overwritten. It does not send email, create an account, or issue an invitation.
The existing operator CLI remains available for reviewing and handling requests.

## In-app analytics

The API forwards allowlisted `quick_entry_used`, `report_exported`,
`pencil_grid_viewed`, and `jacket_checklist_completed` events to the existing US
PostHog project. This is server-side delivery; it adds no browser SDK, cookies,
session replay, or autocapture to the app. Feed generation and activation/funnel
projections remain local to FreeDMS.

Set `AnalyticsVendorKey` to the project's capture token and
`AnalyticsIdentitySecret` to a separately generated private random key of at
least 32 characters. Both parameters are masked and remain in Lambda's encrypted
environment; do not use a PostHog personal API key. Keep the identity secret stable
across releases to retain workspace trends. Rotating it creates new pseudonyms.
`AnalyticsEnabled` defaults to `0`; enable with `1` only after deploying the
compatible application artifact. For an existing stack, first add the parameters
with delivery disabled, update the private release infrastructure/configuration
baseline, promote the attested application release, then enable delivery and
record the final Lambda configuration fingerprint under the operator migration
lock. Preserve all unrelated stack parameters and the live Lambda artifact.

Properties are categorical only, with `source=freedms_app`. Distinct IDs are
HMAC workspace pseudonyms, never user or public dealership IDs. Each event disables
person-profile processing and GeoIP enrichment and forwards no client IP. The
event UUID and timestamp match its tenant-scoped analytics row. To discard even
server IPs from stored events, use PostHog's project-level **Discard client IP
data** setting; `$ip: null` alone is not a project-level retention guarantee.

Verify a real app action (for example an inventory CSV export) in both the owned
analytics log and PostHog's event explorer, matching UUID and occurrence time.
Inspect properties for the expected category and privacy flags, with no customer
content, user identity, or geographic enrichment. HTTP acceptance alone is not
proof of ingestion. CloudWatch API logs record `component=analytics`, event UUID,
and `accepted`, `rejected`, or `unavailable`; they contain no token, workspace ID,
event payload, response body, or exception text. Failures preserve local events
and do not fail the workflow. Delivery has a two-second timeout, no retry queue,
and no historical backfill. Set `AnalyticsEnabled=0` to stop external delivery
while retaining local analytics. No new AWS resources or permissions are needed.

## AI assistant

The assistant is off by default. With `AssistantModelId` empty, the stack behaves
exactly as today. To enable it, set `AssistantModelId` to a tested Bedrock
model or inference profile ID the account can invoke in the stack region (`us-east-1`)
and redeploy. The parameter supplies `FREEDMS_ASSISTANT_MODEL` to the API Lambda.
Set `AssistantFoundationModelId` to the matching foundation-model ID (the same ID
for a directly invoked regional model). Setting only one of the two parameters
fails template validation, so a half-configured assistant cannot deploy. The template
adds only `bedrock:InvokeModel`, scoped to the profile and that model in the three
US routing regions; it grants nothing broader.

Chat and photo prep can be configured independently. `AssistantChatModelId`
and `AssistantPhotoPrepModelId` populate `FREEDMS_ASSISTANT_CHAT_MODEL` and
`FREEDMS_ASSISTANT_PHOTO_PREP_MODEL`. Empty overrides inherit the shared model;
photo prep never inherits a chat-only override. Known text-only models (Ergo 1.0
and Nemotron 3 Super) are unavailable for photo prep, including via the shared
setting. A photo-only configuration does not advertise chat availability.

For each override, supply the matching `AssistantChatModelResources` or
`AssistantPhotoPrepModelResources` comma-separated list of **exact** invocation
ARNs. For a regional model, use its `modelDetails.modelArn` from
`aws bedrock get-foundation-model`. For a cross-region profile, use both its
`inferenceProfileArn` and every `models[].modelArn` returned by
`aws bedrock get-inference-profile --region us-east-1`. These lists allow the
actual destinations (including Ergo's regionless global ARN) without wildcard
model access. Overrides and resources must be supplied together; no default
model or IAM grant is added by an empty override. Verify the ARNs belong to the
chosen model before updating the stack. The operator must apply these changes
through the existing release baseline/migration procedure, not by editing the
Lambda environment directly.

For the limited photo-prep pilot, use `global.anthropic.claude-opus-4-6-v1`
as the photo override and retain Nemotron for chat. Resolve the profile and model
ARNs from Bedrock rather than copying an account-specific ARN. The photo pilot
charges 3 credits per successful observation and requires dealer approval before
inventory changes; AI damage suggestions are withheld. Leave `BriaApiKey` empty
until background-preservation testing passes. See the
[stronger vision evaluation](evaluations/2026-12-05-strong-vision/README.md).
Verify a full photo pass with the actual Lambda role before release, including
failed-photo billing, tenant isolation, review/apply and stale-version rejection.

Ergo requires an 8192-token output cap for its mandatory reasoning. The provider
uses that cap only for the exact US/global Ergo 1.0 profiles; the 15-second call
and 40-second model/tool work limits remain unchanged. Evaluate with
`scripts/assistant-eval.ts` before setting any production override. Evaluation
uses operator credentials, synthetic in-memory records and no production writes;
it does not prove the Lambda role has invocation access. See
[the evaluation guide](assistant-eval-results-template.md).

With no model configured, a signed-in user with an eligible active plan sees
"The AI assistant isn't set up" in the tray after a chat request returns HTTP 503
`ASSISTANT_UNAVAILABLE`. Nothing is simulated. After configuration, the tray can
answer requests; reload a browser session that already reached the unconfigured
state. Availability also requires the D-12 gates: an active plan with credits
(or admin-enabled overage within its cap), and an assistant that is not
admin-disabled.

Create a Secrets Manager JSON secret containing the Stripe credentials and set
`StripeSecretArn` to its ARN. Run `node --import tsx scripts/stripe-setup.ts <arn>`
to configure the sandbox catalog, portal, and webhook and store their IDs and
signing secret. The API reads and caches this secret; secrets are not copied into
Lambda environment variables. The legacy secret/price parameters remain for
backward compatibility and should remain empty for this deployment.

Configure and verify the assistant provider before enabling purchases. The pilot
uses NVIDIA Nemotron 3 Super 120B: set both `AssistantModelId` and
`AssistantFoundationModelId` to `nvidia.nemotron-super-3-120b`. It supports the
assistant's Converse tool flow in `us-east-1`; explicit prompt-cache checkpoints
are omitted for this model. Deploy the compatible provider code before changing
the model parameters, then verify the runtime role's invocation permission and
a complete assistant tool round trip. Record the changed Lambda configuration
fingerprint in the private release baseline so subsequent releases preserve it.
For rollback, use `us.anthropic.claude-sonnet-4-6` with foundation-model ID
`anthropic.claude-sonnet-4-6`; its cache checkpoint remains enabled.

Test keys enable clearly labeled sandbox checkout,
not real payments. Live activation requires an activated Stripe account, a
separate live secret/catalog/webhook, and an end-to-end live configuration check.
The free dealership application does not depend on billing availability.

See [AI assistant documentation](assistant.md) for endpoint behavior and local
stub testing.

## Access-request CAPTCHA

Create a Cloudflare Turnstile widget in Tom's Cloudflare account for `freedms.co`.
Set its public site key as the `TURNSTILE_SITE_KEY` Actions repository variable
and pass it to the packaging step in `.github/workflows/ci.yml` (build job env:
`TURNSTILE_SITE_KEY: ${{ vars.TURNSTILE_SITE_KEY }}` — that one workflow line is
an operator step, since the automation token cannot publish workflow files).
A local packaging run can instead set it in the environment, for example
`TURNSTILE_SITE_KEY=your-public-site-key node ops/releases/package.mjs` with the
usual release environment. The site key is part of the release configuration
digest, so enabling, rotating, or removing it changes the digest and needs
operator review at release approval; a release built without a key keeps the
digest it has today. Set the matching secret in the stack parameter
`TurnstileSecret`, which supplies `TURNSTILE_SECRET` to the API. The secret is
`NoEcho` and must never go in the site build.

The API also binds each successful verification to the hostname Cloudflare
reports: it must be `freedms.co` or a subdomain of it. Set the optional
`TURNSTILE_HOSTNAMES` environment variable (comma-separated domains, subdomains
included) only if the widget serves other domains; it replaces the default
list, so include `freedms.co` in it if that domain must keep working.

Both settings are optional. With neither set, the form retains honeypot-only
protection; without a site key the packager removes the widget and script.
Without the secret the API does not require a challenge. If the site key is unset
while the secret is configured, requests fail closed with a retryable error;
clear the secret as well to return to honeypot-only mode. Configure both halves
together to enable CAPTCHA protection.

## Local verification

### API failure diagnostics

The HTTP API writes JSON access logs to `/aws/apigateway/<stack-name>/access`
with seven-day retention. Logs contain request IDs, timestamps, HTTP methods,
route templates, response statuses, and latency. They exclude actual request
paths, query strings, headers, IP addresses, identity claims, bodies, and error
messages. A route such as `/share/{token}` records the template, never the token.

Use the API request ID to correlate a failing response with its access log.
`lambdaStatus` is the Lambda service invocation status; `applicationStatus` is
the status returned by application code. This distinguishes a rejected Lambda
invocation from a handled application error or a gateway authorization rejection.
See [AWS HTTP API logging variables](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-logging-variables.html).
Metrics alone cannot identify the source of historical failures before logging
was enabled. The two-invocation Lambda reservation remains unchanged; logging
does not increase serving capacity. CloudWatch Logs usage counts toward the
account's shared allowance.

For an existing stack, add the log group and stage access-log settings under the
operator migration lock. Preserve the processed live template, Lambda artifact,
and stack parameters, review the change set, then verify log delivery and
retention before updating the private infrastructure baseline. Do not include
request contents when adding diagnostic fields.

### Build and test

Use Node 24 (`.nvmrc`), then:

```sh
npm ci
npm run build
npm test
python3 -m venv .venv
.venv/bin/pip install aws-sam-cli cfn-lint
sam validate --lint --template-file infra/template.yaml
```

Some SAM/cfn-lint releases predate `AWS::PricingPlanManager::Subscription`. If the
only lint error is its missing schema, obtain the public schema from the selected
AWS region and validate against it rather than ignoring resource validation:

```sh
mkdir -p .pilot/schemas
aws cloudformation describe-type --type RESOURCE \
  --type-name AWS::PricingPlanManager::Subscription --query Schema --output text \
  > .pilot/schemas/pricing-plan.json
.venv/bin/cfn-lint --registry-schemas .pilot/schemas --template infra/template.yaml
```

`.pilot/`, `.venv/`, build output, and `.aws-sam/` are ignored. Keep operator files
mode 0600 inside a mode 0700 directory. Never commit credentials, tokens, emails,
account IDs, or generated stack outputs. Runtime dependencies use Apache-2.0/MIT.

## Deploy and publish

1. Verify `aws sts get-caller-identity`, region, existing DNS, remaining provisioned
   DynamoDB allowance, and CloudFront Free-plan slots. The template allocates
   **5 RCU and 5 WCU**, with no automatic scaling. These allowances are shared with
   other applications; this allocation is not independently guaranteed free.
2. Build, then package with SAM. Use a private artifact bucket or `sam package
   --resolve-s3 --s3-prefix freedms-pilot --template-file infra/template.yaml
   --output-template-file .pilot/packaged.yaml --region us-east-1`.
3. Supply `RootDomain`, the existing `HostedZoneId`, `AlertEmail`, a random
   `OriginSecret` of at least 32 characters, and a unique `CognitoDomainPrefix`.
   Set `PublishSite=false`. Pass parameters in a private file, not shell arguments.
   Create and inspect a CloudFormation change set with `CAPABILITY_IAM`, then execute
   it. Keep the origin credential out of logs, frontend variables, and output files
   intended for sharing.
4. Read stack outputs. Confirm the pricing subscription is `ACTIVE`, its tier is
   `FREE`, and its associated resources are this distribution, WAF ACL, and DNS zone.
   Do not publish if that check fails. The template explicitly selects the Free plan;
   WAF/DNS may accrue standard charges if subscription creation fails.
5. Build the web app with `VITE_API_URL=/api`, `VITE_COGNITO_DOMAIN`, and
   `VITE_COGNITO_CLIENT_ID` from outputs. Set `VITE_COGNITO_USER_POOL_ID` from
   the `CognitoUserPoolId` output to enable in-app SRP sign-in.
   `VITE_AUTH_FLOW=redirect` selects the retained hosted UI for rollback; without
   a pool ID the app also falls back to redirect. `VITE_COGNITO_REGION` optionally
   overrides the region derived from the pool ID. `VITE_COGNITO_ENDPOINT` is only
   for the offline test harness and must be unset for production. Live SRP
   verification happens after the operator deploys the template auth-flow change.
   Upload hashed assets with long immutable
   caching; upload `index.html` last with `Cache-Control: no-store`. Keep previous
   release assets and a copy of each previous index for rollback. Package the marketing
   site with `ops/releases/marketing.mjs`: upload its content-addressed screenshots
   under `marketing/assets/` and its page as `marketing/index.html` in the same
   frontend bucket. The viewer function maps apex requests to that prefix. Upload
   these files before enabling the marketing route; never overwrite the app index
   with the marketing page. Both indexes use `Cache-Control: no-store`.
6. Provision the administrator and optional fictional demo records using the CLI
   below. Verify HTTPS, unauthenticated rejection, login/MFA, tenant isolation,
   documents, and recovery. `PublishSite=false` keeps public app/apex DNS absent;
   `curl --connect-to` can exercise the intended host through the distribution
   before DNS cutover.
7. Update the existing stack with `PublishSite=true`, using previous values for
   unchanged parameters. Verify the apex marketing page, app login, and the public API path.
   Confirm the SNS subscription email to receive operational alarms.

The API entry point receives only verified API Gateway claims. Public routes are
limited to buyer share view/respond/upload, invitation lookup, and ADF intake.
Their existing token checks still apply. Use AWS-managed cache, origin-request,
and response-header policies: custom policies are not eligible for the Free plan.
Invitation acceptance remains Cognito protected. No local session route is deployed.

## Public dealer routes and temporary photos

Public inventory documents, Facebook CSV feeds, dealer pages, and uploaded photo
URLs are served from `https://app.<RootDomain>/public/<tenantId>/...`. CloudFront
forwards `/public/*` to the same protected API origin with caching disabled;
the marketing host rejects these paths. Existing `/api/public/...` photo URLs
remain supported. The viewer function removes a trailing slash before routing.
API Gateway exposes GET only for the inventory documents, feed, photo, and
dealer pages, plus POST only for contact and vehicle inquiries. Other API routes
retain Cognito authentication, and direct-origin requests require the private
origin header.

This rollout needs an operator infrastructure migration before application
promotion: apply the routes, grant table-scoped `dynamodb:UpdateItem` for webhook
settlement, and add the temporary photo storage prefix and lifecycle rules.
Preserve the live Lambda artifact and all existing stack parameters while
applying the template. Verify the reviewed change set, public route contract,
runtime permissions and CloudFront Free subscription; then update the private
release infrastructure baseline and deploy the attested application build.

S3 stores upload parts under `temporary/vehicle-photo-parts/<tenantId>/`. Current
parts become eligible for expiration after one day; their noncurrent versions
expire after one day and expired delete markers are removed. Lifecycle deletion
is asynchronous. Final photos and dealership documents stay under `tenants/`
with the existing retention policy. Apply this before enabling photo uploads;
installations that already used the old part keys need a separately reviewed
cleanup of abandoned `tenants/<tenantId>/vehicle-photo-part-*` objects.

Validate a public inquiry and a webhook claim/terminal settlement with isolated
test records after deployment, then remove those records and verification
resources. Check legacy invite rows for plaintext credentials without logging
token values; remove only the obsolete field after the hash-only application is
deployed, preserving hashes, states and optimistic versions.

## Operator CLI

Create a private JSON file containing these fields (values below are examples):

```json
{
  "accountId": "YOUR_ACCOUNT_ID",
  "region": "us-east-1",
  "stackName": "freedms-pilot",
  "tenantId": "A_NEW_UUID",
  "name": "Pilot Administrator",
  "email": "administrator@example.test",
  "dealership": "Demo Dealership",
  "demo": true,
  "accessFile": "/absolute/private/admin-access.json"
}
```

```sh
npm run pilot -- bootstrap /absolute/private/operator.json
npm run pilot -- demo /absolute/private/operator.json
```

Bootstrap can be retried for the same administrator without replacing existing
records. It saves the temporary credential before making the Cognito write so an
interrupted write can be recovered. Do not rerun with a different person or reuse
an access file for another person. The credential expires after Cognito's temporary
password validity period; resetting it is a separate operator action.

For another user, use a separate config/access file with the same tenant ID,
`actorId` set to the existing administrator's subject, and `role` set to `staff`
or `admin`. Run `npm run pilot -- invite /absolute/private/invite.json`. Privately
share the generated invitation URL and initial credential. No email is sent.
The Cognito email identity belongs to one dealership in this pilot.

The demo loader is never bundled into Lambda or invoked at startup. It checks for
an empty workspace and no webhook destinations, then creates synthetic inventory,
customers with `example.test` addresses, leads, deals, accounting entries, parts,
and service records through the application handlers. Run once before admitting
users. A partial failure stops; inspect the partial records rather than deleting
or blindly rerunning. Never export synthetic VINs to live services.

## Costs and operational limits

- CloudFront subscription: Free, with WAF and this existing DNS zone associated.
- DynamoDB: fixed 5/5 capacity and standard storage; shared account allowances apply.
  Imports and reporting can exhaust burst capacity; monitor throttles before growth.
- Lambda: 256 MB, ARM64, two concurrent invocations, 15-second timeout.
- API Gateway: 5 requests/second and burst 10; requests can incur usage charges.
- Cognito Lite: required software-token MFA; no SMS or paid advanced security tier.
- Documents: encrypted S3, versioning, 30-day noncurrent version expiry. Current
  documents are deleted only by explicit application actions.
- DynamoDB point-in-time recovery: one day. This is separately billed; retained
  storage, backup storage, S3 requests, email, and AI are not guaranteed free.
- Logs: 14 days. No request bodies, bearer tokens, or customer content in access logs.
- The $10 monthly budget is **account-wide**, with actual-cost and forecast alerts.
  It includes other applications and is an alert, not a spending cap.
- SNS alarms cover API errors, Lambda failures, and DynamoDB write throttling. No always-on
  compute, NAT gateway, load balancer, or provisioned Lambda concurrency is created.

## Recovery and rollback

DynamoDB, document storage, frontend storage, and Cognito are retained across stack
removal. Retention prevents accidental deletion but can continue to incur charges.
Restore DynamoDB to a **new** table with point-in-time recovery, verify tenant
records and totals, then explicitly repoint the Lambda/table IAM policy. Never
replace the live table before verifying the restore. S3 deleted objects can be
recovered from retained versions within 30 days. Keep application metadata and
object versions consistent when restoring an attachment.

For application rollback, restore the previous Lambda artifact/template and
previous application and marketing indexes; keep hashed assets immutable. To withdraw the pilot,
remove public DNS with `PublishSite=false`; CloudFront remains reachable by its
service hostname, so revoke memberships or disable the distribution as well if
access itself must stop. Do not delete retained data as a rollback step.

## GitHub Actions releases

`freeDMS CI and release` tests every pull request. Pushes to `master` and manual
runs on `master` also publish `build-<full-source-sha>` with `api.zip`,
`web.tar.gz`, a manifest binding every file, and GitHub build provenance.
Publishing does not deploy. The public repository has no AWS trust or access keys.
The build uses repository variables `VITE_COGNITO_DOMAIN` and
`VITE_COGNITO_CLIENT_ID`, plus optional `VITE_COGNITO_USER_POOL_ID`
(format `us-east-1_xxx`) and `VITE_AUTH_FLOW=redirect` for rollback; these are public browser configuration, not credentials.
The release workflow defaults to `VITE_AUTH_FLOW=inapp` and requires the pool ID.
The manifest configuration digest binds both the pool ID and selected login flow;
switching either requires an independently verified operator baseline update before
approval. Production packaging rejects test Cognito endpoints and region overrides
outside `us-east-1`. The in-app page supports initial authenticator enrollment as
well as password changes and existing authenticator challenges; MFA remains required.
Every release also packages `site/` with content-addressed screenshots under
`marketing/` in `web.tar.gz`. The version-2 manifest binds both frontends. The
marketing page describes the invite-only pilot and links sign-in to the app;
legacy apex `/signup` links point to the pilot information section and `/login`
redirects to the app. Only `POST /api/access-requests` reaches the API on the apex; other unknown apex paths (including other `/api/*` paths) return 404.

Application branding lives in `packages/web/src/assets/` and is referenced through
`src/brand.ts` or the HTML favicon link. Vite emits versioned SVG files under
`assets/`; marketing branding uses the same immutable naming convention under
`marketing/assets/`. Changed logos get new URLs so old releases remain recoverable.
The only public-directory exceptions are `favicon.ico`, `favicon.svg`, and
`apple-touch-icon.png`. These exact keys exist on both hosts and are mutable,
served with `no-store` through the caching-disabled default behavior. Arbitrary
root images remain rejected by the packager, controller, and deployment policy.

### PWA operator migration

Before promoting the first PWA release, update the pinned private controller and
release-role policy together. The manifest, service worker, offline page and
three named app icons are mutable frontend documents: they require the same
conditional writes, snapshots, drift checks and rollback as the indexes. Serve
them with the declared MIME types and `Cache-Control: no-store`; only hashed
assets use immutable caching. The role grants access to the six exact paths.

Under the durable migration lock, snapshot the current baseline and both stack
templates, stage the six verified files from the attested release, and add their
hashes to `marketingDocumentsSha256`. Preserve existing hashes and application
code. Record the new pinned controller and infrastructure digest only after the
IAM change set, public file checks and Free subscription verification succeed.
The first PWA-aware deployment then includes these files in normal recovery.

### Root icon operator migration

Before the first icon-enabled release, hold the durable infrastructure migration
lock and snapshot the current release/configuration and both stack templates.
Verify the target's attested manifest and stage only its six exact icon objects
(app root and `marketing/`) with the declared image content types. Update only
the pilot viewer function and the release role's six object permissions, preserving
the Lambda artifact, stack parameters, Free plan, and all unrelated resources.
Pin the tested private controller in both the workflow and OIDC trust. Verify
each host's icon bytes, content type and `no-store`, then record the source
infrastructure digest and six icon hashes under the existing
`marketingDocumentsSha256` baseline key (the historical key also covers app icons).
Clear the migration lock only after readback and live checks succeed.

Subsequent releases snapshot, conditionally replace, verify, and roll back these
icons alongside the marketing documents and app indexes. Adding or removing a
mutable path requires another explicit operator baseline migration.

The one-time marketing cutover updates only the CloudFront viewer function in the
pilot stack, using its existing packaged template to preserve the Lambda artifact.
An operator must stage the marketing files first, inspect the change set, verify
both hosts and the Free subscription, then record the new infrastructure digest,
`marketingUrl`, and live `marketingIndexSha256` in the private release baseline.
The release-access stack additionally grants read/write access only to
`marketing/index.html` and `marketing/assets/*`; its reviewed controller pin must
match the version-2 controller. Version-1 builds require an operator migration and
are not accepted by this controller.

The private `tomesposito/freedms-deploy` repository contains a manual
`Deploy approved freeDMS release` workflow. Its reusable controller is pinned to a
reviewed commit, and AWS OIDC trust binds that commit, the private repository's
numeric identity, owner identity, `master`, and the dispatch event. Credentials
last 15 minutes. The deployment role can update only this application's Lambda
code, application and marketing indexes/assets, and private release records. It cannot write its own
approvals/configuration, change IAM, deploy infrastructure, provision users, or
access the database/document bucket directly. Deploying code can exercise the
application's runtime permissions, so source review remains required.

### Release an application change

The SEO marketing rollout also requires a one-time operator migration. Stage the
twelve marketing documents (`robots.txt`, `sitemap.xml`, `llms.txt`, `dms-cost.html`,
`free-dealer-management-software.html`, `bhph.html`, `compare.html`, `paperwork.html`,
`recon.html`, `states.html`, `switching.html`, and `404.html`) and their immutable assets from an
attested release before enabling their CloudFront routes. Preserve the live Lambda
artifact when updating the viewer function. Grant the release role access to only
these explicit document keys, pin the updated private controller, verify public
routes and the Free subscription, and record the infrastructure digest and each
document digest under `marketingDocumentsSha256` in the release baseline.

Every subsequent release checks those digests, snapshots all tracked documents,
uses conditional writes, and restores them with the Lambda and both indexes if
promotion fails. External edits stop recovery and retain the durable lock.
Adding or removing a document path requires another operator baseline migration.

For the first help center release, include the 16 HTML documents and the search
index under `marketing/help/`. Use the reviewed controller in both repositories,
pin the private workflow and update the AWS role trust together. Stage the
attested documents and their content-addressed assets before enabling routes.
Record and verify all new digests under the migration lock before promotion.
The controller accepts up to 384 frontend files within the existing byte limits.
CI checks the actual archive against those rules before publishing a build.

The main application table uses top-level numeric `expiresAt` values for
short-lived rate counters. Before enabling TTL, check for existing numeric
values on other item types and verify point-in-time recovery. Confirm the
table referenced by `TABLE_NAME` reports TTL enabled on `expiresAt`.
The separate MCP OAuth table has its own TTL. Existing counters without an
expiration field are unaffected. Rate limits use the current bucket and do
not depend on when DynamoDB removes expired rows.

1. Merge the reviewed change into `master` and wait for the public build to pass.
2. Download `release.json` from `build-<full-source-sha>` and calculate its SHA-256.
   Review backward compatibility, especially stored records, authorization, and
   request/response contracts. The release path supports compatible application
   changes only. It rejects changes to `infra/template.yaml` or hosted frontend
   configuration; infrastructure and data migrations require a separate operator
   deployment and explicit baseline update.
3. From an independently authenticated AWS operator session, approve the exact
   source and manifest. Use GitHub CLI authenticated for public artifact/provenance
   reads (`FREEDMS_GH_BINARY` can select its installed path):

   ```sh
   python3 ops/releases/release_operator.py approve /private/release-operator.json \
     --source FULL_SOURCE_SHA --manifest MANIFEST_SHA256
   ```

   The private operator JSON contains `accountId`, `operatorArn`, and
   `operationsBucket`. Approval verifies the trusted master-build provenance,
   archive/file digests, live application, and current deployment record. It
   expires after four hours and is bound to the exact current state/configuration.
4. Run the private workflow from `master` with `mode=preflight`, that source, and
   that manifest digest. Then run it with `mode=deploy` and the same values.
   `mode=probe` checks OIDC access and the current application without changing it.
5. A successful deployment checks the actual Lambda code digest, both S3 indexes, every
   public application and marketing file, anonymous API rejection, and invalid-share rejection.
   The private current-release record is updated only after those checks pass.
   `release_operator.py status /private/release-operator.json` reads that record and checks
   the live Lambda and both indexes again. These are public smoke checks, not a fresh
   authenticated end-to-end business transaction.

The controller downloads data artifacts only; it never checks out or executes the
requested public source with AWS credentials. Existing frontend assets are kept
and never overwritten with different bytes. The previous Lambda ZIP and both indexes are
saved before promotion. Ordinary failures attempt recovery and verify it; failed
recovery or a lost runner leaves a durable lock that blocks further deployments.

### Interrupted releases and rollback

To return to an earlier compatible published build, independently approve that
build and deploy it through the same workflow. Approval cannot be replayed after
the current release changes. A recovered failed release also changes the current
record, requiring a fresh approval before retrying.

If a job disappears or recovery fails, **do not simply rerun or delete the lock**.
Using independent operator credentials, read `state/lock.json`, its matching
`history/<operation>/snapshot.json`, and the actual Lambda and both indexes. Confirm no job
is running. Restore the snapshot's `api.zip` with Lambda's current `RevisionId`,
wait for the update, restore its `index.html` and `marketing.html` to the application
`index.html` and `marketing/index.html` keys with `Cache-Control: no-store`, and
verify all three hashes against `snapshot.previous`. Write a new current record based
on `snapshot.previous` with a recovery timestamp, then conditionally delete the
observed lock. The snapshot and lock survive cancellation; there is no unattended
watchdog that can guarantee recovery after the runner is lost.

Release access is managed by the separate `infra/release-access.yaml` stack.
Changing the controller requires a new reviewed private commit, updated wrapper
pin, and an independently applied AWS trust change. For emergency shutoff, an
operator can attach an explicit deny-all inline policy to the dedicated deploy
role to block existing sessions, then remove its OIDC trust to block new sessions.
This does not disable runtime roles or alter the shared OpenSight OIDC provider.

GitHub-hosted public builds and the account's included private Actions allowance
avoid an always-on runner. Private minutes, artifact/release retention, S3 release
snapshots, and normal AWS requests remain subject to account quotas and charges.

## AI connection grants

After tenant binding and authorization succeed, MCP requests record a
user/app grant in the dealership partition. The registered app name is saved
with its scopes; last-used time and scopes refresh at most once an hour.
Recording is best effort. Creation and revocation emit atomic outbox events.
Members can revoke their own grants in AI connections; administrators can revoke
any grant in their dealership. Revocation takes effect on the next MCP
request: already-issued access tokens are checked against the grant record on
every call, and token values are never stored. A read revoked grant
returns the normal 401 resource-metadata challenge. Storage errors fall back to
allowing the request; revocation does not provide an outage-time guarantee.
Revoked grants are terminal; re-consent is not implemented here.

## MCP connector

The stateless Streamable HTTP endpoint is `https://app.<RootDomain>/api/mcp`.
Protected Resource Metadata is served at
`https://app.<RootDomain>/api/.well-known/oauth-protected-resource`; unauthenticated
requests advertise that URL in the Bearer challenge. CloudFront strips `/api`;
the API routes are `POST /mcp` and `GET /.well-known/oauth-protected-resource`.
`MCP_RESOURCE_URI` supplies the canonical endpoint and `TOKEN_ISSUER` the Cognito
pool issuer used for token validation. `MCP_OAUTH_DOMAIN` supplies the Cognito
hosted OAuth origin, derived from `CognitoDomainPrefix` in the template.
Local defaults use `http://127.0.0.1:3001/mcp` and a mock token issuer; set
`MCP_OAUTH_DOMAIN` to a test authorization server to exercise local discovery.
The local adapter mounts the same handler; offline tests inject RSA JWKS and a
clock rather than contacting Cognito. Local web ID tokens are not MCP credentials.

The template creates an MCP client with OAuth enabled by default because Muse's callback is pre-registered in `McpCallbackURLs`. Operators can override `McpCallbackURLs`; an empty value disables OAuth flows again. `McpLogoutURLs` is optional.

The registration bridge accepts `POST /mcp/register` (public application URL:
`https://app.<RootDomain>/api/mcp/register`). Consumers that accept an explicit
registration URL can send `client_name`, `redirect_uris`, `grant_types`
(`authorization_code`, optionally `refresh_token`), `response_types` (`code`),
`token_endpoint_auth_method` (`none`), and a space-delimited `scope`.
`application_type` is also accepted when set to `native` (as sent by Codex) or
`web`; this hint does not change callback, scope or client-authentication policy.
Omitted
OAuth metadata defaults to authorization code, code response, no client secret,
and `freedms/mcp.read`. The response is HTTP 201 with the new client ID and
accepted metadata, never a secret. The consumer handles the ID; dealers connect
by signing in and consenting, without copying IDs or registering callbacks.
Self-registration replaces the operator's console app-client creation and
callback entry for these consumers. The ChatGPT manual callback procedure below
remains the fallback for consumers that cannot use this registration address.
Cognito discovery does not advertise `registration_endpoint`. FreeDMS therefore
publishes an OAuth authorization-server metadata facade at
`https://app.<RootDomain>/.well-known/oauth-authorization-server` (#182).
Protected-resource metadata names `https://app.<RootDomain>` as its authorization
server; the facade's `issuer` exactly matches that origin. It advertises the
registration bridge, Cognito authorization/token/revocation endpoints, public
clients (`none`), PKCE S256, authorization-code/refresh grants and the MCP scopes.
It is not an OpenID Connect document: access tokens still have the Cognito pool
issuer and are validated against that issuer and its keys. Existing registered
clients and direct registration URLs continue to work.

For an existing deployment, apply the template's exact GET-only CloudFront
behavior, public API route and `MCP_OAUTH_DOMAIN` environment value as an operator
infrastructure migration. Preserve the live Lambda `CodeUri`, all stack parameters
and unrelated settings. Review the change set, hold the release migration lock,
verify the deployed configuration, and update the private release infrastructure
digest and Lambda configuration fingerprint before approving the new attested
application release through the normal promotion workflow. The new route returns
no usable metadata until that application build is promoted.

Verify the unauthenticated MCP challenge, follow its resource metadata URL, fetch
the named authorization server's `/.well-known/oauth-authorization-server`, and
check that `registration_endpoint` is the public `/api/mcp/register` address.
Starting `codex mcp login freedms` should register a public client and open Cognito
sign-in; the person completes sign-in and MFA. The `/api/session` route must still
reject anonymous requests, and the marketing host must not expose discovery.

The API role adds only `cognito-idp:CreateUserPoolClient` and
`cognito-idp:DeleteUserPoolClient`, scoped to `UserPool.Arn`. The pool ID is derived
from the existing `TOKEN_ISSUER`; no new pool, secret, or SDK dependency is needed.
The bridge creates public authorization-code clients using the template's MCP
settings, including one-hour access tokens and token revocation. Consumers must
send PKCE `code_challenge_method=S256` and its verifier on exchange; Cognito's
app-client configuration has no setting that mandates PKCE.

Redirects must be HTTPS, or HTTP on literal `localhost` / `127.0.0.1` with any
valid port. Wildcards, fragments and credentials are rejected. Unknown scopes
and unsupported grants, response types or authentication methods return HTTP 400
`invalid_client_metadata`. Registration attempts, including invalid requests,
are limited to 10 per five-minute fixed window per API Gateway source IP, with
HTTP 429 and `Retry-After`. Conditional DynamoDB writes share the limit across
Lambda instances. Source addresses are hashed in one reusable operator counter
row per source; caller-supplied forwarding headers are ignored. Behind a proxy,
Gateway's source IP may group multiple consumers, making this limit conservative.
The existing CloudFront WAF limit (600 requests per viewer IP per five minutes)
also applies, as it does to ideas and access requests.

Records live under `TENANT#operator` / `MCPCLIENT#<client_id>` and contain the
client ID, name, redirect URIs, scopes and creation timestamp. Like access-request
bookkeeping, they do not create dealership outbox events. The configured active
pilot operator admin can list them with `GET /admin/mcp-clients` and clean up with
`DELETE /admin/mcp-clients/<client_id>`. Cleanup deletes Cognito first, then the
record; upstream failure retains the record for retry, and an already-missing
Cognito client is safe to retry. Failed record creation triggers compensating
Cognito deletion. If both storage and compensation fail, an operator must reconcile
the orphaned app client in Cognito.

Integration boundary: this bridge registers consumers but does not change #71's
token validation. The MCP server still accepts only access tokens for the configured
`MCP_CLIENT_ID`, never web-client ID tokens. A newly registered client therefore
requires separate client-bound handler configuration before its tokens can call
MCP; registration alone is not an end-to-end connection. Registered-client trust
and grant enforcement need subsequent integration without relaxing token or tenant
validation. There is no RFC 8707 resource-indicator enforcement in this profile.
Scopes are `freedms/mcp.read` and `freedms/mcp.write`; write implies
read. The latter does not grant rights beyond the user's active membership.

Hosted membership writers atomically maintain an immutable
`SUBJECT#<cognito-sub>` / `TENANT` binding in the existing table. The handler
resolves this binding and rechecks the existing tenant membership on every tool
request. Unknown, inactive, ambiguous (local), or unsupported-role users receive
no tools. Existing hosted records need the scoped operator migration before use:
`TABLE_NAME=<table> node --import tsx packages/api/src/mcp-backfill.ts <tenant-id>`.
Run once for each known dealership; it verifies membership and refuses to move
an already-bound subject. Run the migration only for verified existing dealership memberships before enabling an MCP consumer.

Invite records written before token hashing shipped may still carry a plaintext
`token` field at rest (#179). Remove it per dealership with:
`TABLE_NAME=<table> node --import tsx packages/api/src/invite-token-backfill.ts <tenant-id>`.
The backfill drops only the plaintext field — hashes, invite states and versions
are preserved, live invite links keep working, and re-running it is a no-op.
An admin opening the invite list also repairs that dealership's records on a
best-effort basis; the script above is the guaranteed path, so run it for every
dealership rather than relying on admin visits.

Available reads are `search_vehicles`, `get_vehicle`, `list_leads`, `get_lead`,
`list_customers`, `get_customer`, `list_deals`, `get_deal`, `get_service_board`,
`list_parts`, `get_sales_report`, `get_inventory_aging`, `get_trial_balance`, and
`get_lead_summary`. Inventory writes are `create_vehicle`, `update_vehicle`,
`set_vehicle_status`, and `import_vehicles`. Inputs retain REST filters, bounds,
optimistic versions, and integer-cent money. The existing CSV import format is
an explicit exception at the text boundary: dollar cells are converted by the
shared importer to cents; stored values and returned resources remain cents.

These tools invoke the same handler operations in-process. Reads create no new
audit records, matching REST. Every inventory mutation/import outbox event keeps
`actorId` equal to the connecting user and adds `actorType: agent`. The inventory
UI asks for confirmation only on deletion; deletion is not exposed, so none of
these four writes has a `confirm` argument. No token minting, attestation,
signature, compliance sign-off, terms acceptance, or credit certification tools
are exposed. Those actions remain human-only.

### MCP OAuth branding (classic hosted UI)

The pilot's Lite pool uses classic hosted UI. Its default branding is versioned
in `infra/cognito/classic.css` and `infra/cognito/logo.png` (#186). The logo is an
unmodified raster rendering of `packages/web/src/assets/logo.svg`, within
Cognito's 100 KB logo limit. The stylesheet uses the supported classic selectors
and properties, and stays below 3 KB. It matches the app's white surfaces, navy
`#0B1F2C`, orange `#FF6A00`, muted text, rounded 48px controls, system font stack
and focus/error colors. No external font is loaded. The recovery link uses a
darker orange for readable contrast on white. Classic retains its own layout
and flow copy; it cannot reproduce the app's split photo layout. The web/app's
custom sign-in is unchanged.

This is a separate operator-owned Cognito setting, not an application release
or a CloudFormation-managed resource. Use the stack's `CognitoUserPoolId` output;
verify the AWS account, pool and active classic domain before applying it. Save
`get-ui-customization --client-id ALL` and any previous logo in a private operator
directory first. Then, from the repository root:

```sh
aws cognito-idp set-ui-customization \
  --user-pool-id <CognitoUserPoolId> --client-id ALL \
  --css file://infra/cognito/classic.css \
  --image-file fileb://infra/cognito/logo.png
aws cognito-idp get-ui-customization \
  --user-pool-id <CognitoUserPoolId> --client-id ALL
```

Use `ALL` so existing and newly registered MCP clients inherit the same branding
without adding Cognito permissions to the registration bridge. Check that those
clients have no overriding customization. The web client's hosted fallback also
inherits these defaults; the normal in-app SRP sign-in remains unchanged. Keep
`EnableManagedLoginBranding=false`; enabling it is a different migration.

Verify the CSS readback, served logo, and real OAuth sign-in/recovery screens at
desktop and mobile widths. Allow up to one minute for Cognito's cache. Verify
a newly created public client inherits the assets, then remove only that
verification client (and its registration record if created through the bridge).
MFA uses the same hosted styling; complete credential/MFA verification with the
account owner when needed. Never submit
dummy password-reset requests or print tokens in verification logs.

To roll back, reapply the saved CSS and logo together using the same command.
If the original pool had no branding, use empty CSS and an empty image file to
reset the defaults, then verify the readback and hosted page. This does not
change callbacks, tokens, MFA, pool tier, app code or the release baseline.
For an updated app logo, render the SVG again with a trusted SVG renderer and
visually compare it before replacing the PNG; on macOS `sips -s format png
packages/web/src/assets/logo.svg --out infra/cognito/logo.png` preserves the
existing artwork. Review the complete assets before applying an update.

See [AWS classic branding](https://docs.aws.amazon.com/cognito/latest/developerguide/hosted-ui-classic-branding.html)
and [SetUICustomization](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_SetUICustomization.html).

The optional managed-login alternative remains in the template. When
`EnableManagedLoginBranding=true`, both app clients have `AWS::Cognito::ManagedLoginBranding` resources with navy
`#0B1F2C`, orange `#FF6A00`, rounded inputs/buttons and an embedded base64 copy of
`packages/web/src/assets/logo.svg`. SVG is supported, so no raster conversion or
external image hosting is necessary. Settings follow the
[AWS branding schema example](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-cognito-managedloginbranding.html).
The schema does not expose arbitrary font loading; Inter is not forced. Layout
remains Cognito's, not a custom page. **Activation prerequisite:** the current
LITE pool/classic domain must be moved to a managed-login-capable tier and domain
version before applying these branding resources. The flag defaults to false so the Lite pool and custom in-app login can be deployed without those prerequisites. MCP OAuth works with the classic hosted UI and does not require enabling managed-login branding.

For Muse (`custom.freedms`), `https://agent.meta.ai/api/hatch/oauth/callback` is pre-registered by default in the template. The only remaining operator registration step is a stack deploy/update with a reviewed stack parameter update. For an existing stack with an explicit `McpCallbackURLs` value, include Muse's callback in that value; an override replaces the default, so include every callback you intend to retain.

For ChatGPT, create a custom MCP server at `https://app.<RootDomain>/api/mcp` using OAuth and the dedicated client ID. Copy the exact production redirect URI from its management screen into `McpCallbackURLs`; do not guess a callback ID or use a wildcard. New connections can use callback-specific URLs when the issuer does not advertise RFC 9207 support. See [OpenAI authentication documentation](https://developers.openai.com/plugins/build/auth). Register the callback with a reviewed stack parameter update, then sign in and approve the requested scopes in ChatGPT. Public endpoint checks alone do not verify the final OAuth connection.


### Branded MCP OAuth rollout (#188)

The custom connector flow uses the ordinary FreeDMS login/MFA components and an
explicit app/dealership/permissions consent page at `/?mcp_oauth=1`. Passwords and
MFA stay with Cognito. Normal web/app sign-in and its session storage are unchanged.

1. Hold the operator infrastructure migration lock and snapshot current release,
   configuration and Lambda code/configuration. Preserve all current stack
   parameters and the live Lambda `CodeUri`. Add `McpOAuthTable` (encrypted,
   on-demand, TTL `expiresAt`), narrow Get/Put/Update permissions, and the exact
   public `/mcp/oauth/{interaction,authorize,token,revoke}` routes. Stage
   `McpCustomOAuthEnabled=0`. New environment keys are `MCP_OAUTH_TABLE`,
   `MCP_CALLBACK_URLS` and `MCP_CUSTOM_OAUTH_ENABLED`.
2. Review the change set, execute, verify the existing Lambda code digest and
   unrelated settings, then record the new template digest and configuration
   fingerprint in the private release baseline before releasing the lock.
3. Promote the tested, attested master release through preflight and deploy.
4. Under a fresh migration lock, change `McpCustomOAuthEnabled` to `1`, preserve
   the just-deployed Lambda code, verify the configuration and update its baseline.
5. Verify discovery advertises the application-domain authorize/token/revoke
   endpoints. Register a real connector, complete sign-in and MFA personally,
   review consent, verify tool discovery, refresh and revoke. Anonymous endpoint
   checks do not prove the authenticated flow.

The cookie is Secure/HttpOnly/SameSite=Strict and host-only; interaction endpoints
require the configured application Origin and a separate CSRF secret. The existing API Gateway browser-origin policy is unchanged; native/server
OAuth clients can call the public token/revoke endpoints. CloudFront
must forward cookies, Origin and Content-Type on `/api/*` (the existing API
behavior does). Opaque codes/access/refresh tokens are stored only as hashes;
TTL cleanup never substitutes for expiry validation. Code or refresh replay
invalidates the authorization family. Reconsent creates a new generation so old
tokens stay invalid. Account → AI connections remains the user's removal control.

Rollback discovery with `McpCustomOAuthEnabled=0` and the same locked baseline
procedure. Keep this release or a compatible successor running to honor existing
opaque connections. If rolling back to older code, those clients must reconnect
through Cognito. Keep the classic branding assets and registration bridge for
this fallback. Never delete the token table to implement rollback or revocation.

### OAuth discovery cache (#204)

The exact public `/.well-known/oauth-authorization-server` behavior uses AWS
managed `CachingOptimized`, supported on the CloudFront Free plan. Successful
static metadata specifies a 300-second shared-cache lifetime; no viewer headers, cookies, or query strings
are forwarded on this behavior. Private API routes retain caching disabled and
`no-store`. Origin 500/502/503/504 responses have zero error-cache TTL. The
managed policy has a one-second minimum TTL, so do not attach it to private
responses or treat it as a guarantee of zero error retention. Custom cache
policies are rejected by the Free plan. This
reduces repeat discovery traffic against the pilot's two reserved Lambda slots
without raising concurrency; a cold cache can still reach the origin.

Apply the distribution changes under the operator migration
lock, then deploy the API header change. Verify repeated discovery requests
produce a CloudFront hit, metadata is unchanged, and private API responses are
still `no-store`. Configuration changes can take up to five minutes to reach
discovery clients; invalidate this exact path for an urgent OAuth change.
