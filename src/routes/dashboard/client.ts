// The dashboard's client script, inlined into the page by routes/ui.ts.
//
// Each part is a String.raw template, so none may contain a backtick or a
// dollar-brace sequence. The parts share one script scope and are joined in
// dependency order; BOOT_JS runs last and starts every load.
//
// The script builds every node with createElement / createElementNS and sets
// data through textContent, never innerHTML, so dataset ids, labels, and
// country names cannot inject markup. Every request is a GET to the public read
// API; it holds no credential and never writes (#8).

import { CHANNELS_JS } from "./channels";
import { CHARTS_JS } from "./charts";
import { CORE_JS } from "./core";
import { EXPLORER_JS } from "./explorer";
import { FORMAT_JS } from "./format";
import { MIRROR_JS } from "./mirror";
import { MODALITY_JS } from "./modality";
import { MODEL_JS } from "./model";
import { OVERVIEW_JS } from "./overview";
import { RANGE_JS } from "./range";
import { REACH_JS } from "./reach";
import { SCALE_JS } from "./scale";
import { SERIES_JS } from "./series";
import { SNAPSHOT_JS } from "./snapshot";
import { THEME_JS } from "./theme";
import { USAGE_JS } from "./usage";
import { VIEWER_JS } from "./viewer";

const BOOT_JS = String.raw`
load();
loadHistory();
// No dates after today (UTC): nothing has been counted there yet.
document.getElementById("range-start").max = todayUtc();
document.getElementById("range-end").max = todayUtc();
document.querySelectorAll("[data-range]").forEach(function (button) { button.addEventListener("click", function () { const r = presetRange(button.dataset.range); if (!r) return; document.getElementById("range-start").value = r.start; document.getElementById("range-end").value = r.end; const custom = document.getElementById("range-custom"); if (custom) custom.open = false; loadSelectedRange(); }); });
document.getElementById("range-start").addEventListener("change", loadSelectedRange);
document.getElementById("range-end").addEventListener("change", loadSelectedRange);
// Regrouping re-renders the loaded series; it only requests if nothing covers the range.
document.getElementById("grouping").addEventListener("change", loadSeries);
// The page opens on everything stored: from day 0, which the archive window
// tells, through yesterday. Without it (no series yet, or the request failed)
// it opens on the last 30 days.
fetchSeriesWindow(seriesArchiveWindow(todayUtc()));
whenArchiveSettled(function () {
  // A range the reader picked while the archive loaded stands.
  if (!rangePending()) return;
  const initialRange = dayZeroRange(state.dayZero) || rangeFor(30);
  document.getElementById("range-start").value = initialRange.start;
  document.getElementById("range-end").value = initialRange.end;
  loadSelectedRange();
});
`;

export const CLIENT_JS = [
  FORMAT_JS,
  RANGE_JS,
  THEME_JS,
  SERIES_JS,
  MODEL_JS,
  CHANNELS_JS,
  SCALE_JS,
  CORE_JS,
  CHARTS_JS,
  USAGE_JS,
  VIEWER_JS,
  REACH_JS,
  MODALITY_JS,
  EXPLORER_JS,
  SNAPSHOT_JS,
  MIRROR_JS,
  OVERVIEW_JS,
  BOOT_JS,
].join("\n");
