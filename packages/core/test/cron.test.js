/** Cron parser and next-fire computation, including London DST transitions. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCronFires, describeCron, localParts, nextFire, nextRunAtFor, parseCron } from "@duskfleet/core";

const LONDON = "Europe/London";

test("parses the Factory expressions and describes them", () => {
  assert.equal(describeCron(parseCron("0 8-20 * * 1-5")), "weekdays 08–20 at :00");
  assert.equal(describeCron(parseCron("30 8-20 * * 1-5")), "weekdays 08–20 at :30");
  assert.equal(describeCron(parseCron("45 7 * * 1-5")), "weekdays at 07:45");
  assert.equal(describeCron(parseCron("*/15 * * * *")), "every day, every 15 min");
  assert.deepEqual([...parseCron("0 9 * * mon-fri").dayOfWeek], [1, 2, 3, 4, 5]);
  assert.deepEqual([...parseCron("0 0 1 jan,jul * ").month], [1, 7]);
  assert.deepEqual([...parseCron("0 0 * * 7").dayOfWeek], [0], "7 means Sunday");
});

test("describeCron: the common shapes of real schedules (#634)", () => {
  const d = (expr) => describeCron(parseCron(expr));
  // several minutes evenly spaced over every hour
  assert.equal(d("0,30 * * * *"), "every day, every 30 min (:00, :30)");
  assert.equal(d("10,40 * * * *"), "every day, every 30 min (:10, :40)");
  assert.equal(d("20,50 * * * *"), "every day, every 30 min (:20, :50)");
  // several minutes with a range of hours
  assert.equal(d("25,55 8-20 * * 1-5"), "weekdays 08–20 at :25 and :55");
  assert.equal(d("17,47 7-21 * * *"), "every day 07–21 at :17 and :47");
  // a step
  assert.equal(d("*/20 8-20 * * 1-5"), "weekdays 08–20, every 20 min");
  assert.equal(d("5-59/20 * * * *"), "every day, every 20 min from :05");
  assert.equal(d("* * * * *"), "every day, every minute");
  // a step within a single hour names that hour, never "09–09"
  assert.equal(d("*/20 9 * * *"), "every day 09:00–09:59, every 20 min");
  assert.equal(d("* 9 * * *"), "every day 09:00–09:59, every minute");
  assert.equal(d("*/15 7 * * 1-5"), "weekdays 07:00–07:59, every 15 min");
  assert.equal(d("5-59/20 9 * * *"), "every day 09:00–09:59, every 20 min from :05");
  // minutes not evenly spaced are listed
  assert.equal(d("10,20,45 * * * *"), "every day hourly at :10, :20 and :45");
  assert.equal(d("0,30 9 * * 1-5"), "weekdays at 09:00 and 09:30");
});

test("describeCron: every hour reads hourly, not 00–23 (the branch was unreachable)", () => {
  assert.equal(describeCron(parseCron("5 * * * *")), "every day hourly at :05");
  assert.equal(describeCron(parseCron("0 0-23 * * 1-5")), "weekdays hourly at :00");
});

test("describeCron: null when there is no short description, never the expression", () => {
  assert.equal(describeCron(parseCron("0 9 1 * *")), null, "a day of month");
  assert.equal(describeCron(parseCron("0 9 * 1,7 *")), null, "some months");
  assert.equal(describeCron(parseCron("0 9,13,17 * * *")), null, "scattered hours");
  assert.equal(describeCron(parseCron("1,2,3,5,8 * * * *")), null, "many scattered minutes");
});

test("rejects malformed expressions and unknown zones", () => {
  assert.throws(() => parseCron("0 8 * *"), /5 fields/);
  assert.throws(() => parseCron("60 * * * *"), /out of range/);
  assert.throws(() => parseCron("0 20-8 * * *"), /reversed/);
  assert.throws(() => parseCron("0 * * * xyz"), /unknown name/);
  assert.throws(() => nextFire(parseCron("* * * * *"), new Date(), "Mars/Olympus"), /unknown time zone/);
});

test("next fire respects weekdays and hours in London time", () => {
  const spec = parseCron("30 8-20 * * 1-5");
  // Friday 2026-10-09 20:31 London (BST, UTC+1) → next is Monday 2026-10-12 08:30 BST = 07:30Z
  const after = new Date("2026-10-09T19:31:00Z");
  const next = nextFire(spec, after, LONDON);
  assert.equal(next.toISOString(), "2026-10-12T07:30:00.000Z");
  const p = localParts(next, LONDON);
  assert.deepEqual([p.weekday, p.hour, p.minute], [1, 8, 30]);
});

test("next fire is strictly after the reference minute", () => {
  const spec = parseCron("0 8-20 * * 1-5");
  const at = new Date("2026-10-07T09:00:00Z"); // Wednesday 10:00 BST, on the hour
  assert.equal(nextFire(spec, at, LONDON).toISOString(), "2026-10-07T10:00:00.000Z");
});

test("DST: clocks go back on 2026-10-25, a 09:00 London job fires once at 09:00 GMT", () => {
  const spec = parseCron("0 9 * * *");
  // Saturday 24 Oct 2026 10:00 BST
  const sat = nextFire(spec, new Date("2026-10-24T09:30:00Z"), LONDON);
  assert.equal(sat.toISOString(), "2026-10-25T09:00:00.000Z", "Sunday 09:00 GMT (UTC+0 after the change)");
  const mon = nextFire(spec, sat, LONDON);
  assert.equal(mon.toISOString(), "2026-10-26T09:00:00.000Z");
});

test("DST: clocks go back on 2026-10-25, a 01:30 London job in the repeated hour fires once, at 01:30 BST", () => {
  const spec = parseCron("30 1 * * *");
  assert.equal(spec.fixedTime, true);
  const first = nextFire(spec, new Date("2026-10-24T02:00:00Z"), LONDON);
  assert.equal(first.toISOString(), "2026-10-25T00:30:00.000Z", "first occurrence, 01:30 BST");
  const next = nextFire(spec, first, LONDON);
  assert.equal(next.toISOString(), "2026-10-26T01:30:00.000Z", "not again at 01:30 GMT");
  // Created after the first occurrence: the repeated 01:30 GMT is still not a fire.
  assert.equal(nextFire(spec, new Date("2026-10-25T00:45:00Z"), LONDON).toISOString(), "2026-10-26T01:30:00.000Z");
});

test("DST: clocks go back on 2026-11-01, a 01:15 New York job fires once", () => {
  const spec = parseCron("15 1 * * *");
  const first = nextFire(spec, new Date("2026-10-31T12:00:00Z"), "America/New_York");
  assert.equal(first.toISOString(), "2026-11-01T05:15:00.000Z", "01:15 EDT");
  assert.equal(nextFire(spec, first, "America/New_York").toISOString(), "2026-11-02T06:15:00.000Z");
});

test("DST: clocks go back, jobs with * in the minute or hour field fire in both copies of the hour", () => {
  const every30 = parseCron("*/30 1 * * *");
  assert.equal(every30.fixedTime, false);
  const fires = [];
  let t = new Date("2026-10-24T23:00:00Z");
  for (let i = 0; i < 4; i++) {
    t = nextFire(every30, t, LONDON);
    fires.push(t.toISOString());
  }
  assert.deepEqual(fires, [
    "2026-10-25T00:00:00.000Z",
    "2026-10-25T00:30:00.000Z",
    "2026-10-25T01:00:00.000Z",
    "2026-10-25T01:30:00.000Z",
  ]);
  const hourly = parseCron("30 * * * *");
  assert.equal(hourly.fixedTime, false);
  assert.equal(nextFire(hourly, new Date("2026-10-25T00:30:00Z"), LONDON).toISOString(), "2026-10-25T01:30:00.000Z");
});

test("DST: clocks go forward on 2026-03-29, a 01:30 London job that does not exist that night is skipped to the next day", () => {
  const spec = parseCron("30 1 * * *");
  const next = nextFire(spec, new Date("2026-03-28T02:00:00Z"), LONDON); // Sat 02:00 GMT
  assert.equal(next.toISOString(), "2026-03-30T00:30:00.000Z", "Monday 01:30 BST");
});

/** The next `count` fires after `from`, in UTC, as ISO strings. */
function fires(expression, from, count = 4) {
  const spec = parseCron(expression);
  const out = [];
  let t = new Date(from);
  for (let i = 0; i < count; i++) {
    t = nextFire(spec, t, "UTC");
    out.push(t.toISOString().slice(0, 10));
  }
  return out;
}

// Friday 2026-12-04 10:00 UTC, the reference of #538.
const FRI = "2026-12-04T10:00:00Z";

test("day fields: both restricted without a star = either one matching fires (Vixie OR)", () => {
  // The 1st of the month or any Monday.
  assert.deepEqual(fires("0 9 1 * 1", FRI), ["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]);
  assert.deepEqual(fires("0 9 1 * 1", "2026-12-29T10:00:00Z", 2), ["2027-01-01", "2027-01-04"]);
});

test("day fields: a star-step day field counts as unrestricted, so both must match (Vixie AND, #538)", () => {
  // Odd days of the month that are Monday to Friday.
  assert.deepEqual(fires("0 9 */2 * 1-5", FRI), ["2026-12-07", "2026-12-09", "2026-12-11", "2026-12-15"]);
  // Mondays only.
  assert.deepEqual(fires("0 9 */1 * 1", FRI), ["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]);
  // The 1st of the month only.
  assert.deepEqual(fires("0 9 1 * */1", FRI, 2), ["2027-01-01", "2027-02-01"]);
  // A star-step alone still filters: odd days.
  assert.deepEqual(fires("0 9 */2 * *", FRI, 3), ["2026-12-05", "2026-12-07", "2026-12-09"]);
});

test("29 February fires on the next leap day, across a non-leap century year (#514)", () => {
  const spec = parseCron("0 9 29 2 *");
  assert.equal(
    nextRunAtFor("0 9 29 2 *", LONDON, new Date("2026-11-25T06:30:00Z")),
    "2028-02-29T09:00:00.000Z",
    "from a non-leap year",
  );
  const first = nextFire(spec, new Date("2028-01-01T00:00:00Z"), LONDON);
  assert.equal(first.toISOString(), "2028-02-29T09:00:00.000Z");
  assert.equal(nextFire(spec, first, LONDON).toISOString(), "2032-02-29T09:00:00.000Z", "four years later");
  // 2100 is not a leap year: 2096 to 2104 is the longest gap between two 29 Februaries,
  // eight years. With a weekday as well the gap reaches 40 years (#647, test below).
  const after2096 = nextFire(spec, new Date("2096-02-29T09:00:00Z"), LONDON);
  assert.equal(after2096.toISOString(), "2104-02-29T09:00:00.000Z");
  assert.doesNotThrow(() => assertCronFires(spec));
});

test("a cron with no real calendar day never fires and is refused (#514)", () => {
  assert.throws(() => assertCronFires(parseCron("0 9 31 2 *")), /never fires: day 31 does not exist in feb/);
  assert.throws(() => assertCronFires(parseCron("0 9 31 4 *")), /never fires: day 31 does not exist in apr/);
  assert.throws(() => assertCronFires(parseCron("0 9 30,31 2 *")), /day 30,31 does not exist in feb/);
  assert.throws(() => assertCronFires(parseCron("0 9 31 apr,jun,sep,nov *")), /in apr,jun,sep,nov/);
  // One real day among them, or a restricted weekday (cron ORs the two), is enough.
  assert.doesNotThrow(() => assertCronFires(parseCron("0 9 31 2,3 *")));
  assert.doesNotThrow(() => assertCronFires(parseCron("0 9 31 2 mon")));
  assert.doesNotThrow(() => assertCronFires(parseCron("0 9 * * *")));
  assert.equal(nextFire(parseCron("0 9 31 2 *"), new Date("2026-11-25T06:30:00Z"), LONDON), null);
  // A star-step weekday ANDs (Vixie, #538): it cannot save a day that does not exist.
  assert.throws(() => assertCronFires(parseCron("0 9 31 2 */1")), /day 31 does not exist in feb/);
  assert.throws(() => assertCronFires(parseCron("0 9 31 4 */2")), /day 31 does not exist in apr/);
});

test("hourly jobs in a zone far from UTC", () => {
  const spec = parseCron("0 9-17 * * 1-5");
  const next = nextFire(spec, new Date("2026-10-09T23:30:00Z"), "Asia/Tokyo"); // Sat 08:30 JST
  assert.equal(next.toISOString(), "2026-10-12T00:00:00.000Z", "Monday 09:00 JST");
});

test("reaches multi-decade gaps for leap day + weekday and 1st-of-month + weekday (#647)", () => {
  const feb29Sun = parseCron("0 9 29 2 */7");
  assert.equal(
    nextFire(feb29Sun, new Date("2032-02-29T09:00:00Z"), LONDON)?.toISOString(),
    "2060-02-29T09:00:00.000Z",
    "28-year gap between 2032 and 2060",
  );
  assert.equal(
    nextFire(feb29Sun, new Date("2088-02-29T09:00:00Z"), LONDON)?.toISOString(),
    "2128-02-29T09:00:00.000Z",
    "40-year gap across non-leap century year 2100",
  );

  const feb1Mon = parseCron("0 9 */31 2 1");
  assert.equal(
    nextFire(feb1Mon, new Date("2027-02-01T09:00:00Z"), LONDON)?.toISOString(),
    "2038-02-01T09:00:00.000Z",
    "11-year gap for Feb 1 on Monday",
  );
});
