/**
 * A schedule's cron on its card: the expression in the chip, then its description when core's
 * `describeCron` has one (issue #634). No description = the chip alone, never the expression twice.
 */
export function CronSummary({
  cron,
  cronHuman,
  timeZone,
}: {
  cron: string;
  cronHuman: string | null;
  timeZone: string;
}) {
  return (
    <>
      <span className="cron-chip" title={`cron "${cron}" evaluated in ${timeZone}`}>
        {cron}
      </span>
      {cronHuman && <span title={timeZone}>{cronHuman}</span>}
    </>
  );
}
