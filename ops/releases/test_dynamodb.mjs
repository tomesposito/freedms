import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('the application table used for rate limits has its own numeric expiresAt TTL', () => {
  const template = readFileSync('infra/template.yaml', 'utf8');
  const application = template.match(/^ +TABLE_NAME: !Ref (\w+)$/m)?.[1];
  const oauth = template.match(/^ +MCP_OAUTH_TABLE: !Ref (\w+)$/m)?.[1];
  assert.ok(application && oauth);
  assert.notEqual(application, oauth);
  for (const name of [application, oauth]) {
    const block = template.split('\n  ' + name + ':\n')[1].split(/\n  \S/)[0];
    assert.match(block, /^    Type: AWS::DynamoDB::Table$/m);
    assert.match(block, /^      TimeToLiveSpecification: {AttributeName: expiresAt, Enabled: true}$/m);
  }
});
