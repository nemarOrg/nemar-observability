// Signal viewer tab: first-party use only, for now.
//
//   First-party   viewer opens and interactions on nemar.org, from the website
//                 event metrics the audience answer already carries.
//   Third-party   embed loads on other sites: shown as coming soon. The edge
//                 keeps counting them (/api/embeds), so the history is there
//                 when the page draws them again.
//
// It stores nothing and sends no request of its own (#8).
//
// Part of the inlined client script (see client.ts): a String.raw template, so
// no backticks and no dollar-brace sequences.

export const VIEWER_JS = String.raw`
// ---------- signal viewer ----------
function renderViewer() {
  const root = document.getElementById("viewer-first");
  if (!root) return;
  try {
    renderViewerFirst(root);
  } catch (err) {
    console.error("[ui] viewer display failed:", err);
    stateMessage(root, "error", "Could not display viewer activity", "It loaded, but this page could not show it. Try again, or reload the page.", renderViewer);
  }
}
function renderViewerFirst(root) {
  const range = selectedRange();
  if (rangePending()) { markRefreshing(root, gridSkeleton); return; }
  if (!validRange(range.start, range.end)) {
    stateMessage(root, "info", "Choose a valid UTC date range.", "The start date must be a real day on or before the end date.");
    return;
  }
  if (state.audienceFailed) {
    stateMessage(root, "error", "Could not load viewer activity", "Website figures for these dates are unknown right now, which is not the same as zero.", loadAudience);
    return;
  }
  if (state.audienceLoading || !state.audience || state.audience.start !== range.start || state.audience.end !== range.end) {
    markRefreshing(root, gridSkeleton);
    return;
  }
  const figures = viewerFirstParty(state.audience.payload);
  settle(root);
  const card = el("article", "card viewer-card");
  const head = el("div", "card-head");
  const titles = el("div", "card-titles");
  const titleRow = el("div", "title-row");
  titleRow.appendChild(el("h3", "card-title", "On nemar.org"));
  titleRow.appendChild(infoDisclosure("About viewer activity on nemar.org", "An open is one time the signal viewer mounted on a nemar.org page, and an interaction is an action taken inside it. Both are recorded unless the visitor has opted out of website analytics, so they undercount. Sessions are anonymous browsers, not identified people."));
  titles.appendChild(titleRow);
  titles.appendChild(el("p", "card-sub", "From website analytics"));
  head.appendChild(titles);
  head.appendChild(audienceBadge(figures.status));
  card.appendChild(head);
  if (figures.status === "unconfigured") {
    card.appendChild(el("p", "fine", "Viewer counts start once website event tracking is confirmed in production. Until then they are unknown, not zero."));
    root.appendChild(card);
    return;
  }
  const measures = el("div", "measures");
  audienceMeasure(measures, "Viewer opens", figures.opens.events);
  audienceMeasure(measures, "Sessions that opened it", figures.opens.visitors);
  audienceMeasure(measures, "Interactions", figures.interactions.events);
  audienceMeasure(measures, "Sessions that interacted", figures.interactions.visitors);
  card.appendChild(measures);
  const details = disclosure("Coverage and source details");
  details.appendChild(el("p", "fine", "Verified event coverage: " + (figures.coverage ? rangeText(figures.coverage.start, figures.coverage.end) + " (UTC)" : "unavailable")));
  if (figures.note) details.appendChild(el("p", "fine", figures.note));
  card.appendChild(details);
  root.appendChild(card);
}
`;
