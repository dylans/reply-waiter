import '../scripts/isolate-credentials.mjs';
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

test('cancellations run independently of review CI and require job evidence', () => {
  const settings = { flagCancelledRuns: true };
  for (const host of [githubAdapter(assert.fail, 'example/app'), gitlabAdapter(assert.fail, { host: 'example.org', project: 'example/app' })]) {
    assert.deepEqual(Object.keys(reviewFeatures(host, settings)), ['cancellations']);
    const both = { ...settings, watchReviewCI: true };
    assert.deepEqual(Object.keys(reviewFeatures(host, both)), ['reviewCI', 'cancellations']);
    host.capabilities.delete('cancellationJobs');
    assert.deepEqual(Object.keys(reviewFeatures(host, both)), ['reviewCI']);
  }
});

test('review holds need reviewer evidence and run independently of CI', () => {
  const settings = { holdReviewRequests: true };
  for (const host of [githubAdapter(assert.fail, 'example/app'), gitlabAdapter(assert.fail, { host: 'example.org', project: 'example/app' })]) {
    assert.deepEqual(Object.keys(reviewFeatures(host, settings)), ['holds']);
    host.capabilities.delete('reviews');
    assert.deepEqual(reviewFeatures(host, settings), {});
  }
});

test('commit subjects require comparisons and remain off by default on both hosts', () => {
  for (const host of [githubAdapter(assert.fail, 'example/app'), gitlabAdapter(assert.fail, { host: 'example.org', project: 'example/app' })]) {
    const settings = { showCommitSubjects: true };
    assert.deepEqual(Object.keys(reviewFeatures(host, settings)), ['commits']);
    host.capabilities.delete('compare');
    assert.deepEqual(reviewFeatures(host, settings), {});
  }
});

test('author readiness is opt-in, independent of review CI and does not require premium approval rules', () => {
  const config = { watchReady: true };
  const github = githubAdapter({ graphql: assert.fail }, 'example/app');
  const gitlab = gitlabAdapter(assert.fail, { host: 'example.org', project: 'example/app' });
  gitlab.capabilities.delete('approvalRules');
  for (const host of [github, gitlab]) {
    assert.deepEqual(reviewFeatures(host, { watchReady: false }), {});
    assert.deepEqual(Object.keys(reviewFeatures(host, config)), ['readiness']);
    for (const missing of ['request', 'checks', 'reviews', 'comments']) {
      const capabilities = new Set(host.capabilities);
      capabilities.delete(missing);
      assert.deepEqual(reviewFeatures({ capabilities }, config), {});
    }
  }
});
