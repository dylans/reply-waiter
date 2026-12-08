export function turnedGreen(seen, { head, failing, pending, passed }) {
  const sameHead = seen?.head === head;
  const hadProblem = Boolean(sameHead && seen.hadProblem);
  const reportedBefore = Boolean(sameHead && seen.reported);
  const report = Boolean(passed) && hadProblem && !reportedBefore;
  return {
    report,
    next: { head, hadProblem: hadProblem || Boolean(failing) || Boolean(pending), reported: reportedBefore || report },
  };
}
