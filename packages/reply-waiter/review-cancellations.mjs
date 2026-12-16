import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './watcher-runtime.mjs';
import { githubDefaults } from './watcher-defaults.mjs';
import { claimGate } from './review-poll.mjs';

export const cancellations = { setting: 'flagCancelledRuns', enabled: watchJobs, requires: ['reviewEvidence', 'checks', 'reactions', 'cancellationJobs'], poll };

function retryPolicy(config) {
  if (!config.autoRerun || config.retryCommands === 'user') return;
  const policy = { ...githubDefaults.autoRerun, ...config.autoRerun };
  const { maxPerHead, cancelledDuplicates, flakyJobs } = policy;
  if (!Number.isSafeInteger(maxPerHead) || maxPerHead < 1 || typeof cancelledDuplicates !== 'boolean' ||
      !Array.isArray(flakyJobs) || !flakyJobs.every(item => typeof item === 'string' && /[^*\s]/.test(item))) return;
  if (cancelledDuplicates || flakyJobs.length) return policy;
}

export function watchJobs(config) {
  return config.flagCancelledRuns || Boolean(retryPolicy(config));
}

export function retryGuidance(retryCommands) {
  return retryCommands === 'user' ? '. Retry commands are for the user only. Never rerun automatically.' : '';
}

function cancellationNotices(jobs, host, repo) {
  const active = new Set(jobs.filter(job => ['success', 'running', 'in_progress', 'queued', 'pending', 'waiting', 'requested'].includes(job.result)).map(job => job.name));
  const notices = new Map();
  for (const job of jobs) {
    if (!['cancelled', 'canceled'].includes(job.result)) continue;
    const { name, id } = job;
    const duplicate = active.has(name);
    let message = duplicate ? `cancelled duplicate: ${name}` : `cancelled: ${name}`;
    if (duplicate && /^\d+$/.test(id)) {
      message += host === 'github' ? `, run ${id}, rerun with: gh run rerun ${id} -R ${repo}` : `, job ${id}, retry with: glab ci retry ${id} -R ${repo}`;
    }
    notices.set(job, message);
  }
  return notices;
}

function matchesName(name, pattern) {
  const parts = pattern.split('*');
  if (parts.length === 1) return name === pattern;
  const first = parts.shift();
  const last = parts.pop();
  if (!name.startsWith(first) || !name.endsWith(last)) return false;
  let start = first.length;
  for (const part of parts) {
    const index = name.indexOf(part, start);
    if (index === -1) return false;
    start = index + part.length;
  }
  return start <= name.length - last.length;
}

function retrySlot({ target, sha }, job, limit) {
  const dir = path.join(stateDir(), 'auto-reruns');
  const key = [target.service, target.host, target.repo ?? target.project, sha, job.name];
  const hash = createHash('sha256').update(JSON.stringify(key)).digest('hex');
  for (let index = 0; index < limit; index++) {
    const file = path.join(dir, `${hash}-${index}`);
    if (fs.existsSync(file)) {
      const id = fs.readFileSync(file, 'utf8');
      if (!id || id === job.jobId) return;
      continue;
    }
    return () => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        fs.writeFileSync(file, job.jobId, { flag: 'wx', mode: 0o600 });
        return true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return false;
      }
    };
  }
}

function eligible(job, jobs, policy) {
  if (!job.jobId || !job.name) return false;
  if (['failure', 'failed'].includes(job.result)) return policy.flakyJobs.some(pattern => matchesName(job.name, pattern));
  return policy.cancelledDuplicates && ['cancelled', 'canceled'].includes(job.result) &&
    jobs.some(other => other.current && other.name === job.name && other.result === 'success');
}

async function retryJobs(jobs, policy, evidence, claimOptions, state) {
  const retried = new Map();
  let error;
  let authorized = evidence.own;
  for (const job of jobs) {
    if (!eligible(job, jobs, policy)) continue;
    const reserve = retrySlot(evidence, job, policy.maxPerHead);
    if (!reserve) continue;
    if (!authorized && !await evidence.reviewed()) {
      state.ciClaim = await claimGate(evidence, undefined, claimOptions);
      if (!state.ciClaim.active) break;
    }
    authorized = true;
    try {
      const url = await evidence.retryJob(job, reserve);
      if (url) retried.set(job, `requested rerun of ${job.name} (${url})`);
    } catch (failure) {
      error ??= failure;
    }
  }
  if (retried.size && state.trackRuns !== undefined) state.trackRuns = true;
  return { retried, error };
}

async function poll({ evidence, me, now, claimHours, previous = {}, claimChecked, config, baseline }) {
  const { sha, target, own, reviewer, cancellationJobs } = evidence;
  const state = {};
  const claimOptions = { me, now, claimHours };
  try {
    if (!own && !reviewer) {
      if (!claimChecked) state.ciClaim = await claimGate(evidence, previous.ciClaim, claimOptions);
      if (!(state.ciClaim ?? previous.ciClaim)?.active) return { state };
    }
    const { jobs, pending, approval } = await cancellationJobs();
    if (pending !== undefined) state.trackRuns = pending;
    const policy = me && sha && !baseline && evidence.retryJob && retryPolicy(config);
    const { retried, error } = policy ? await retryJobs(jobs, policy, evidence, claimOptions, state) : { retried: new Map() };
    const notices = [...retried.values()];
    if (config.flagCancelledRuns) {
      const messages = cancellationNotices(jobs, target.service, target.repo ?? target.project);
      const waiting = approval && !own && !config.watchReviewCI;
      state.cancellations = JSON.stringify([sha, ...messages.values(), ...(waiting ? [approval] : [])]);
      if (state.cancellations !== previous.cancellations) {
        for (const [job, message] of messages) if (!retried.has(job)) notices.push(message);
        if (waiting) notices.push(approval);
      }
    }
    return { state, error, notices: notices.length ? notices : undefined };
  } catch (error) {
    return { state, error };
  }
}
