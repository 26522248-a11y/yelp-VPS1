'use strict';
// Canonical Yelp review permalink. Yelp's share links carry the review encid as
// the `hrid` query parameter on the business page; the same id is what the
// adapter reads from review_share redirects.

function reviewLink(alias, encid) {
  const a = String(alias || '').trim();
  const e = String(encid || '').trim();
  if (!a || !e) return '';
  return `https://www.yelp.com/biz/${encodeURIComponent(a)}?hrid=${encodeURIComponent(e)}`;
}

module.exports = { reviewLink };
