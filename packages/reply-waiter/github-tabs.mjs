import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { stateFiles } from './wake-engine/index.mjs';
import { activeBound, anyCase, pullKey } from './github-routing.mjs';
import { login } from './github-adapter.mjs';
import { modeFor } from './presets.mjs';

export const tabs = { requires: ['reactions'], poll };

function poll({ notifyReview, repo, pull, recent, decision, now, claims }) {
  if (!notifyReview || !recent || !decision.direct || decision.action === 'queue') return;
  return notifyReview({ repo, pull, now: now(), claims });
}

export const pullUrl = (repo, pull) => `https://github.com/${repo}/pull/${pull.number}/changes`;

function reviewTabSchedule(hours) {
  if (hours == null) return () => false;
  const { start, end, timeZone } = hours;
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!clock.test(start) || !clock.test(end)) return () => true;
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
    return now => {
      const time = formatter.format(new Date(now));
      return start < end ? time >= start && time < end : time >= start || time < end;
    };
  } catch {
    return () => true;
  }
}

export function reviewTabNotifier({ config, store, profile, env = process.env, platform = process.platform, run = execFileSync, reporter }) {
  const ci = env.CI || env.GITHUB_ACTIONS || env.BUILDKITE || env.JENKINS_URL || env.TF_BUILD;
  if (config.openReviewTabs !== true || ci || (modeFor(profile, 'review') ?? 'wake') !== 'wake') return;
  const opened = stateFiles({ dir: store.dir });
  const quietAt = reviewTabSchedule(config.openReviewTabsQuietHours);
  return async ({ repo, pull, now, claims }) => {
    const key = pullKey(repo, pull.number);
    if (profile?.reviewAuthors && !profile.reviewAuthors.includes(login(pull))) return;
    const id = createHash('sha256').update(`${key.toLowerCase()}:${pull.head.sha}`).digest('hex');
    if (!opened.claimOnce('github-review-tab', id, now) || quietAt(now)) return;
    if (activeBound(store.bound(), now)[anyCase(key)] || store.claims()[anyCase(key)] || claims().length) return;
    const url = pullUrl(repo, pull);
    const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
    const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
    try {
      run(command, args, { stdio: 'ignore', timeout: 5000 });
    } catch (error) {
      await reporter.reportOnce(`review-tab:${id}`, error, { service: 'github' });
    }
  };
}
