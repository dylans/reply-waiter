export const githubDefaults = {
  "flagCancelledRuns": false,
  "retryCommands": "agent",
  "autoRerun": {
    "cancelledDuplicates": false,
    "flakyJobs": [],
    "maxPerHead": 1
  },
  "watchReviewCI": false,
  "holdReviewRequests": false,
  "showCommitSubjects": false,
  "watchReady": false,
  "readyReviewerMax": {
    "blocking": 0
  },
  "readyReviewerCheck": null,
  "readyReviewerGraceSeconds": 300,
  "readyReviewer": null,
  "ignoreReviewers": [],
  "agents": null,
  "usageWindowDays": 14,
  "fallbackToOtherAgent": false,
  "repos": [],
  "ghUser": null,
  "ignoreAuthors": [],
  "quiet": {
    "selfCaused": true,
    "mergeOnly": true,
    "botComments": true,
    "respectStance": true,
    "digest": true,
    "repeatCap": true
  },
  "reviewBots": [],
  "ignoreCommenters": [],
  "reviewRules": [],
  "openReviewTabs": false,
  "openReviewTabsQuietHours": null,
  "pollSeconds": 300,
  "firstRunLookbackHours": 24,
  "remindMinutes": 30,
  "remindWithinDays": 7,
  "watchOwnPullRequests": true,
  "watchReviewQueue": true,
  "watchReviewThreads": false,
  "scope": true,
  "reviewClaimHours": 4,
  "folders": {}
};

export const gitlabDefaults = {
  "flagCancelledRuns": false,
  "retryCommands": "agent",
  "autoRerun": {
    "cancelledDuplicates": false,
    "flakyJobs": [],
    "maxPerHead": 1
  },
  "watchReviewCI": false,
  "holdReviewRequests": false,
  "showCommitSubjects": false,
  "watchReady": false,
  "ignoreReviewers": [],
  "agents": null,
  "usageWindowDays": 14,
  "fallbackToOtherAgent": false,
  "projects": [],
  "ignoreAuthors": [],
  "reviewRules": [],
  "events": {
    "opened": true,
    "ready": true,
    "issue": true,
    "comment": true,
    "review": true,
    "pipeline": true
  },
  "pollSeconds": 120
};

export const gitlabProjectDefaults = {
  "host": "gitlab.com",
  "mineOnly": false
};
