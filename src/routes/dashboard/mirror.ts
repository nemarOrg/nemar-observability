// The "OpenNeuro mirror" card: time to publish and availability of NEMAR's
// OpenNeuro mirrors, drawn from the section's `openneuro_mirror` payload
// (src/lib/openneuro-publish.ts). Public aggregates only; it names no dataset.
// An unknown figure reads "Unknown", never 0, and a snapshot taken before
// nemar-db holds the figures' tables says they are not yet available.
//
// Part of the inlined client script (see client.ts): a String.raw template, so
// no backticks and no dollar-brace sequences.

export const MIRROR_JS = String.raw`
// ---------- OpenNeuro mirror ----------
const MIRROR_SECTION = "openneuro_mirror";
function isCount(v) { return typeof v === "number" && Number.isFinite(v) && v >= 0; }
function isHoursOrNull(v) { return v === null || isCount(v); }
// The payload this card can draw, or null (the generic card is drawn instead).
function mirrorPayload(section) {
  const p = section && section.openneuro_mirror;
  if (!isObject(p)) return null;
  if (p.state === "not_yet_available") return p;
  if (p.state !== "available") return null;
  const t = p.time_to_publish; const a = p.availability;
  if (!isObject(t) || !isObject(t.buckets) || !isObject(a) || !Array.isArray(p.daily)) return null;
  const b = t.buckets;
  if (![b.under_6h, b["6h_to_24h"], b.over_24h, b.unknown, t.backlog_published].every(isCount)) return null;
  if (!isHoursOrNull(t.median_hours) || !isHoursOrNull(t.p90_hours)) return null;
  if (![a.mirrors, a.complete, a.under_90_pct, a.incomplete_90_pct_or_more, a.unknown].every(isCount)) return null;
  if (!p.daily.every(function (d) { return isObject(d) && typeof d.date === "string" && isHoursOrNull(d.median_hours); })) return null;
  return p;
}
function mirrorHours(v) { return v === null ? "Unknown" : humanHours(v); }
function mirrorRow(list, label, value, hint, note) {
  const row = el("li", "health-row");
  row.appendChild(stateMark("info"));
  const name = el("span", "health-label");
  name.appendChild(el("span", null, label));
  if (hint) name.appendChild(infoDisclosure("About " + label, hint));
  row.appendChild(name);
  const cell = el("span", "health-value");
  if (note) cell.appendChild(el("span", "health-share", note));
  cell.appendChild(el("strong", null, value));
  row.appendChild(cell);
  list.appendChild(row);
}
function mirrorTrend(days) {
  const wrap = el("div", "mirror-trend");
  const known = days.filter(function (d) { return d.median_hours !== null; }).length;
  if (!known) {
    wrap.appendChild(el("p", "fine", "No first import with a known time to publish in this window, so there is no trend to draw."));
  } else {
    wrap.appendChild(lineChart({
      points: days.map(function (d) { return { value: d.median_hours }; }),
      unit: "hours",
      height: 160,
      ariaLabel: "Median hours to publish per day, " + rangeText(days[0].date, days[days.length - 1].date) + " (UTC)",
      description: "A day with no timed first import is a gap, not zero.",
      tickLabel: function (i) { return shortDay(days[i].date); },
      tooltip: function (i) {
        const d = days[i];
        return {
          title: longDay(d.date) + " (UTC)" + (i === 0 ? ", partial: the window starts during this day" : ""),
          value: d.median_hours === null ? "No timed first import" : "Median " + mirrorHours(d.median_hours),
          notes: [
            num(d.under_6h + d["6h_to_24h"]) + " within 24 hours",
            d.over_24h ? num(d.over_24h) + " after 24 hours" : "",
            d.unknown ? num(d.unknown) + " with an unknown time" : "",
            d.backlog ? num(d.backlog) + " from the backlog" : ""
          ]
        };
      }
    }));
  }
  const details = disclosure("Show exact values (" + days.length + " days)", "values");
  const table = el("table", "data-table");
  const head = el("thead"); const hr = el("tr");
  ["Day (UTC)", "Under 6 h", "6 to 24 h", "Over 24 h", "Unknown", "Backlog", "Median"].forEach(function (name, i) {
    hr.appendChild(scoped(el("th", i ? "num" : null, name), "col"));
  });
  head.appendChild(hr); table.appendChild(head);
  const body = el("tbody");
  days.forEach(function (d) {
    const tr = el("tr");
    // The window is the last 30 days to the hour, as nemar-cli computes it, so its first day is partial.
    tr.appendChild(scoped(el("th", null, shortDay(d.date) + (d === days[0] ? " (partial)" : "")), "row"));
    [d.under_6h, d["6h_to_24h"], d.over_24h, d.unknown, d.backlog].forEach(function (v) { tr.appendChild(el("td", "num", num(v))); });
    tr.appendChild(el("td", "num", mirrorHours(d.median_hours)));
    body.appendChild(tr);
  });
  table.appendChild(body);
  const scroll = el("div", "table-scroll"); scroll.appendChild(table);
  details.appendChild(scroll);
  wrap.appendChild(details);
  return wrap;
}
function mirrorCard(section) {
  const p = mirrorPayload(section);
  if (!p) return healthCard(section);
  const card = el("article", "card health-card mirror-card");
  card.id = cardId(section.key);
  const head = el("div", "card-head");
  const titles = el("div", "card-titles");
  titles.appendChild(el("h3", "card-title", section.label));
  titles.appendChild(el("p", "card-sub", sourceLine(section)));
  head.appendChild(titles);
  card.appendChild(head);
  const mirrors = (section.metrics || []).find(function (m) { return m.key === MIRROR_SECTION + ".public"; });
  if (p.state === "not_yet_available") {
    card.appendChild(el("p", "mirror-state", "Time to publish and availability are not yet available."));
    card.appendChild(el("p", "fine", "NEMAR starts recording them with its next release. Until then they are unknown, which is not the same as zero."));
    if (mirrors) {
      const list = el("ul", "health-rows");
      mirrorRow(list, mirrors.label, num(mirrors.value), mirrors.hint);
      card.appendChild(list);
    }
    return card;
  }
  const t = p.time_to_publish; const b = t.buckets;
  card.appendChild(el("h4", "mirror-heading", "Time to publish, last " + p.window_days + " days"));
  const times = el("ul", "health-rows");
  mirrorRow(times, "Median", mirrorHours(t.median_hours), "From the OpenNeuro snapshot to public on NEMAR, over first imports whose time is known. Unknown when there are none.");
  mirrorRow(times, "90th percentile", mirrorHours(t.p90_hours));
  mirrorRow(times, "Within 6 hours", num(b.under_6h));
  mirrorRow(times, "6 to " + p.target_hours + " hours", num(b["6h_to_24h"]));
  mirrorRow(times, "Over " + p.target_hours + " hours", num(b.over_24h));
  mirrorRow(times, "Time unknown", num(b.unknown), "Published, but when the snapshot's clock started is not known. Never counted as zero hours.");
  mirrorRow(times, "Backlog published", num(t.backlog_published), "Snapshots made before NEMAR began recording snapshot times. Counted, never timed, and left out of the median and 90th percentile.");
  card.appendChild(times);
  card.appendChild(el("p", "fine", p.measured_since
    ? "Measured since " + formatDateTime(p.measured_since) + "."
    : "No discovery scan has recorded snapshot times yet, so first imports so far are backlog or unknown, and none is timed."));
  card.appendChild(mirrorTrend(p.daily));
  const a = p.availability;
  card.appendChild(el("h4", "mirror-heading", "Availability"));
  const avail = el("ul", "health-rows");
  if (mirrors) mirrorRow(avail, mirrors.label, num(mirrors.value), mirrors.hint);
  // A share of the measured mirrors, the same string nemar.org's status card prints; an unknown
  // mirror is neither complete nor incomplete (nemar-cli ADR 0054), and none measured is Unknown.
  const measured = Math.max(0, a.mirrors - a.unknown);
  mirrorRow(avail, "Complete", measured ? partShare(a.complete, measured) : "Unknown",
    "Every file the dataset declares is present on NEMAR, as a share of the mirrors whose availability was measured.",
    num(measured) + " of " + num(a.mirrors) + " measured");
  mirrorRow(avail, "90 percent or more present", num(a.incomplete_90_pct_or_more));
  mirrorRow(avail, "Under 90 percent present", num(a.under_90_pct));
  mirrorRow(avail, "Availability unknown", num(a.unknown), "No availability report yet, or one that could not measure the bytes. Never counted as zero.");
  card.appendChild(avail);
  const age = a.generated_at_age_hours;
  card.appendChild(el("p", "fine", age && age.median !== null
    ? "Availability reports are a median of " + mirrorHours(age.median) + " old; the oldest is " + mirrorHours(age.oldest) + "."
    : "No availability report has been recorded yet."));
  return card;
}
`;
