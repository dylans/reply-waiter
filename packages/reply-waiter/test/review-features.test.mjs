import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubAdapter } from '../github-adapter.mjs';
import { gitlabAdapter } from '../gitlab-adapter.mjs';
import { reviewFeatures } from '../review-features.mjs';

test('review CI is opt-in and needs the host to provide all review evidence', () => {
  const settings = { watchReviewCI: true };
  for (const host of [githubAdapter(assert.fail, 'example/app'), gitlabAdapter(assert.fail, { host: 'example.org', project: 'example/app' })]) {
    assert.deepEqual(reviewFeatures(host, {}), {});
    assert.deepEqual(reviewFeatures(host, { watchReviewCI: false }), {});
    assert.equal(typeof reviewFeatures(host, settings).reviewCI, 'function');
    for (const missing of ['reviewEvidence', 'checks', 'request', 'reactions']) {
      const capabilities = new Set(host.capabilities);
      capabilities.delete(missing);
      assert.deepEqual(reviewFeatures({ capabilities }, settings), {});
    }
  }
});
