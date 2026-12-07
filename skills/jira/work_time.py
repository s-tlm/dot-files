# /// script
# requires-python = ">=3.11"
# ///
"""Work out the working time a Jira ticket spent in In Progress or Review.

Reads the ticket's status changes from stdin as a JSON array, oldest first:

    [{"at": "2026-12-03T09:39+1100", "to": "In Progress"},
     {"at": "2026-12-07T09:53+1100", "to": "Done"}]

Prints {"timeSpent": "2d 14m", "seconds": 58440, "started": "..."}. Only
Monday to Friday, 09:00 to 17:00 in --tz counts, so a work day is 8h, which
matches this Jira site's 1d = 8h. Run with --self-test to check the maths.
"""

import argparse
import json
import sys
from datetime import datetime, time, timedelta, tzinfo
from zoneinfo import ZoneInfo

ACTIVE = {"In Progress", "Review"}
DAY_START, DAY_END = time(9), time(17)


def active_intervals(changes: list[dict], end: datetime) -> list[tuple[datetime, datetime]]:
    """Pair each move into an active status with the next move to an inactive one."""
    intervals, start = [], None
    for change in changes:
        at = datetime.fromisoformat(change["at"])
        if change["to"] in ACTIVE and start is None:
            start = at
        elif change["to"] not in ACTIVE and start is not None:
            intervals.append((start, at))
            start = None
    if start is not None:
        intervals.append((start, end))
    return intervals


def working_seconds(start: datetime, end: datetime, tz: tzinfo) -> int:
    """Seconds between start and end that fall inside working hours."""
    # shortcut: ignores public holidays and leave, add a holiday list if that skews worklogs.
    start, end = start.astimezone(tz), end.astimezone(tz)
    total, day = 0.0, start.date()
    while day <= end.date():
        if day.weekday() < 5:
            low = max(start, datetime.combine(day, DAY_START, tz))
            high = min(end, datetime.combine(day, DAY_END, tz))
            total += max(0.0, (high - low).total_seconds())
        day += timedelta(days=1)
    return int(total)


def jira_duration(seconds: int) -> str:
    """Format seconds as a Jira duration, with 1w = 5d and 1d = 8h."""
    minutes, parts = round(seconds / 60), []
    for unit, size in (("w", 5 * 8 * 60), ("d", 8 * 60), ("h", 60), ("m", 1)):
        count, minutes = divmod(minutes, size)
        if count:
            parts.append(f"{count}{unit}")
    return " ".join(parts)


def summarise(changes: list[dict], end: datetime, tz: tzinfo) -> dict:
    intervals = active_intervals(changes, end)
    seconds = sum(working_seconds(low, high, tz) for low, high in intervals)
    return {
        "timeSpent": jira_duration(seconds),
        "seconds": seconds,
        "started": intervals[0][0].strftime("%Y-%m-%dT%H:%M:%S.000%z") if intervals else None,
    }


def self_test() -> None:
    tz, now = ZoneInfo("Australia/Sydney"), datetime.now(ZoneInfo("UTC"))
    # Thu 09:39 to Mon 09:53: 7h 21m + 8h + 53m.
    one_spell = [{"at": "2026-12-03T09:39+1100", "to": "In Progress"}, {"at": "2026-12-07T09:53+1100", "to": "Done"}]
    assert summarise(one_spell, now, tz)["timeSpent"] == "2d 14m"
    # Review counts and Blocked doesn't: 1h on Thu, then 2h on Fri, ending in Review.
    with_blocked = [
        {"at": "2026-12-03T15:00+1100", "to": "In Progress"},
        {"at": "2026-12-03T16:00+1100", "to": "Blocked"},
        {"at": "2026-12-04T09:00+1100", "to": "Review"},
        {"at": "2026-12-04T10:00+1100", "to": "In Progress"},
        {"at": "2026-12-04T10:30+1100", "to": "Review"},
        {"at": "2026-12-04T11:00+1100", "to": "Done"},
    ]
    assert summarise(with_blocked, now, tz)["timeSpent"] == "3h"
    # Overnight counts 16:00 to 17:00 and 09:00 to 10:00 only.
    overnight = [{"at": "2026-12-03T16:00+1100", "to": "Review"}, {"at": "2026-12-04T10:00+1100", "to": "Done"}]
    assert summarise(overnight, now, tz)["timeSpent"] == "2h"
    # A weekend-only spell and a ticket that was never active log nothing.
    weekend = [{"at": "2026-12-05T10:00+1100", "to": "In Progress"}, {"at": "2026-12-06T12:00+1100", "to": "Done"}]
    assert summarise(weekend, now, tz)["seconds"] == 0
    assert summarise([{"at": "2026-12-03T09:00+1100", "to": "Done"}], now, tz)["started"] is None
    print("self-test passed")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--tz", default="Australia/Sydney", help="time zone for working hours")
    parser.add_argument("--end", help="ISO time that closes an open active spell (default: now)")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return
    tz = ZoneInfo(args.tz)
    end = datetime.fromisoformat(args.end) if args.end else datetime.now(tz)
    try:
        changes = json.load(sys.stdin)
        result = summarise(changes, end, tz)
    except (json.JSONDecodeError, KeyError, TypeError, ValueError) as error:
        sys.exit(f"invalid status changes on stdin: {error}")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
