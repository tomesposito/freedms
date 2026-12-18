import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const template = readFileSync('infra/template.yaml', 'utf8');

function resource(name) {
  const block = template.split(`\n  ${name}:\n`)[1];
  assert.ok(block, `Missing ${name}`);
  return block.split(/\n  \S/)[0].trimEnd();
}

test('SES signs mail and uses a custom MAIL FROM under the root domain', () => {
  const identity = resource('SesDomainIdentity');
  assert.match(identity, /^    Type: AWS::SES::EmailIdentity$/m);
  assert.match(identity, /^      EmailIdentity: !Ref RootDomain$/m);
  assert.match(identity, /DkimAttributes:\n        SigningEnabled: true$/m);
  assert.match(identity, /FeedbackAttributes:\n        EmailForwardingEnabled: true$/m);
  assert.match(identity, /MailFromAttributes:\n        MailFromDomain: !Sub 'mail\.\$\{RootDomain\}'\n        BehaviorOnMxFailure: USE_DEFAULT_VALUE$/m);
});

for (const [name, type, value] of [
  ['MailFromMxRecord', 'MX', "!Sub '10 feedback-smtp.${AWS::Region}.amazonses.com'"],
  ['MailFromSpfRecord', 'TXT', `'"v=spf1 include:amazonses.com -all"'`],
]) {
  test(`MAIL FROM publishes the SES ${type} record in the root hosted zone`, () => {
    assert.equal(resource(name), `    Type: AWS::Route53::RecordSet
    Properties:
      HostedZoneId: !Ref HostedZoneId
      Name: !Sub 'mail.\${RootDomain}'
      Type: ${type}
      TTL: 300
      ResourceRecords:
        - ${value}`);
  });
}
