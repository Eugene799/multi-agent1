import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cloudflareErrorGuidance,
  describeCloudflareError,
} from './cloudflare-errors';

test('a wrong-endpoint rejection says where an account-owned token verifies', () => {
  const detail = describeCloudflareError(
    [{ code: 1000, message: 'Invalid API Token' }],
    401
  );

  assert.match(detail, /Invalid API Token/);
  assert.match(detail, /accounts\/\{id\}\/tokens\/verify/);
  assert.match(detail, /CLOUDFLARE_ACCOUNT_ID/);
});

test('a missing workers.dev subdomain says how to register one', () => {
  for (const code of [10007, 10032]) {
    const detail = describeCloudflareError(
      [{ code, message: 'workers.dev subdomain not found' }],
      404
    );
    assert.match(detail, /workers\.dev subdomain/);
    assert.match(detail, /Workers & Pages/);
  }
});

test('a taken subdomain says to choose another', () => {
  const detail = describeCloudflareError(
    [{ code: 10031, message: 'subdomain unavailable' }],
    409
  );
  assert.match(detail, /unavailable/);
  assert.match(detail, /different one/);
});

test('a missing permission names the permission to add', () => {
  const detail = describeCloudflareError(
    [{ code: 9109, message: 'Unauthorized to access requested resource' }],
    403
  );
  assert.match(detail, /Workers Scripts: Edit/);
});

test('an unmapped code keeps Cloudflare\'s own message unchanged', () => {
  const detail = describeCloudflareError(
    [{ code: 7003, message: 'No route for that URI' }],
    404
  );

  assert.equal(detail, 'No route for that URI');
  assert.equal(cloudflareErrorGuidance(7003), undefined);
});

test('an empty error list falls back to the HTTP status', () => {
  assert.equal(describeCloudflareError([], 502), 'HTTP 502');
  assert.equal(describeCloudflareError(undefined, 500), 'HTTP 500');
});
