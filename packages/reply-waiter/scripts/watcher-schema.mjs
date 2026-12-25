const github = ['github'];
const gitlab = ['gitlab'];
const both = [...github, ...gitlab];

export function defineSettings(entries) {
  const schema = {};
  for (const [key, hosts, type, value, description, options] of entries) {
    if (Object.hasOwn(schema, key)) throw new Error(`Duplicate setting ${key}`);
    if (!hosts.length || hosts.some(host => !both.includes(host))) throw new Error(`Unsupported host for ${key}`);
    for (const host of Object.keys(options?.overrides ?? {})) {
      if (!hosts.includes(host)) throw new Error(`Unsupported override for ${key} on ${host}`);
    }
    schema[key] = { hosts, type, default: value, description, ...options };
  }
  return schema;
}

const review = [
  ['flagCancelledRuns', both, 'boolean', false, 'Flag cancelled duplicates and show the retry command.'],
  ['retryCommands', both, 'string', 'agent', 'Use `agent` to show the command without a restriction or `user` to reserve retries for you and disable automatic retries.'],
  ['autoRerun', both, 'object', { cancelledDuplicates: false, flakyJobs: [], maxPerHead: 1 }, 'Opt in to retry cancelled duplicates or failed jobs matching a name pattern. The limit applies per job name and head commit.'],
  ['watchReviewCI', both, 'boolean', false, 'Notify once when pending checks finish on a change you review.'],
  ['holdReviewRequests', both, 'boolean', false, 'Hold reminders while another human reviewer requests changes.'],
  ['showCommitSubjects', both, 'boolean', false, 'Show commit subjects and file counts since your review.'],
  ['watchReady', both, 'boolean', false, 'Notify when your change is ready to queue or merge.'],
  ['readyReviewerMax', github, 'object', { blocking: 0 }, 'Explicit limits require the corresponding counts. Omit to allow a successful reviewer check without counts.', { label: 'Implicit zero blocking' }],
  ['readyReviewerCheck', github, 'string', null, 'Check to use when no companion review links the summary.'],
  ['readyReviewerGraceSeconds', github, 'integer', 300, 'Seconds to allow for a delayed summary after the check finishes.'],
  ['readyReviewer', github, 'string', null, 'Reviewer whose summary must pass for readiness.', { example: 'review-bot[bot]' }],
  ['ignoreReviewers', both, 'array', [], 'Reviewers whose change requests cannot hold reminders.', { omit: true }],
];

const projectExamples = [
  { project: 'acme/web', folder: '~/code/web' },
  { host: 'gitlab.example.com', project: 'acme/api', folder: '~/code/api', mineOnly: true },
];

const core = [
  ['agents', both, 'array', null, 'Override [automatic routing](#watcher-routing) with a list of `claude`, `codex` and `opencode`. Use `[]` to pause.', { omit: true, label: 'Automatic' }],
  ['usageWindowDays', both, 'number', 14, 'How long an action can guide routing for this provider.', { omit: true }],
  ['fallbackToOtherAgent', both, 'boolean', false, 'Let the other agent take unowned work when the preferred agent has no matching session.', { omit: true }],
  ['repos', github, 'array', [], 'Watch owner/name repositories. An empty list falls back to your profile.', { example: ['your-org/your-repo'] }],
  ['projects', gitlab, 'array', [], 'Each project needs a project path and a session folder. See [GitLab setup](#gitlab-merge-requests-issues-and-pipelines-in-projects-you-work-on).', {
    example: projectExamples,
    fields: {
      host: { type: 'string', default: 'gitlab.com', description: 'GitLab server for this project.' },
      mineOnly: { type: 'boolean', default: false, description: 'Limit updates to your own or assigned work and requests for your review.' },
    },
  }],
  ['ghUser', github, 'string', null, 'Select a gh account when you have several.', { example: 'your-github-login' }],
  ['ignoreAuthors', both, 'array', [], 'Skip reviews of these authors. GitLab also skips their comments and issues.', {
    example: ['dependabot[bot]'], overrides: { gitlab: { example: ['alerts-bot'] } },
  }],
  ['quiet', github, 'object', { selfCaused: true, mergeOnly: true, botComments: true, respectStance: true, digest: true, repeatCap: true }, 'Set any [quiet alert rule](#quiet-alerts) to false to disable just that rule.'],
  ['reviewBots', github, 'array', [], 'Allow findings, questions and review decisions from these automated reviewers and readyReviewer.'],
  ['ignoreCommenters', github, 'array', [], 'Ignore these accounts’ comments on your pull requests.'],
  ['reviewRules', both, 'array', [], 'Apply the first matching [review rule](#choosing-what-to-review).'],
  ['openReviewTabs', github, 'boolean', false, 'Open the /changes page when someone requests your review directly.'],
  ['openReviewTabsQuietHours', github, 'object', null, 'Use {"start":"23:30","end":"05:45","timeZone":"America/Phoenix"} to silence tabs overnight. Omit timeZone for local time. Equal endpoints or invalid ranges suppress all tabs.'],
  ['events', gitlab, 'object', { opened: true, ready: true, issue: true, comment: true, review: true, pipeline: true }, 'Set individual event kinds to false to silence them.', { label: 'All enabled' }],
  ['pollSeconds', both, 'number', 300, 'Seconds between polls.', { overrides: { gitlab: { default: 120 } } }],
  ['firstRunLookbackHours', github, 'number', 24, 'Hours of feedback and pull request updates to include on the first poll.', { omit: true }],
  ['remindMinutes', github, 'number', 30, 'Minutes between reminders for an outstanding review.', { omit: true }],
  ['remindWithinDays', github, 'number', 7, 'Remind only for pull requests updated within this many days.', { omit: true }],
  ['watchOwnPullRequests', github, 'boolean', true, 'Watch feedback on your pull requests.', { omit: true }],
  ['watchReviewQueue', github, 'boolean', true, 'Watch teammate pull requests for review.', { omit: true }],
  ['watchReviewThreads', github, 'boolean', false, 'Report thread resolution changes with a GraphQL call per pull request.', { omit: true }],
  ['scope', github, 'boolean', true, 'Route by branch and comments as well as claim, and hold closures until the turn ends.', { omit: true }],
  ['reviewClaimHours', github, 'number', 4, 'Hours another reviewer’s 👀 reaction holds a review wake.', { omit: true }],
  ['folders', github, 'object', {}, 'Map folders outside a checkout to repositories, e.g. {"/Users/me/work":"acme/app"}.', { omit: true }],
];

export const schema = defineSettings([...review, ...core]);
