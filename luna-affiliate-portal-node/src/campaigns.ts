import type { Query } from './store.js';

/** Keep previously named campaigns; exclude old unlabelled "general" link traffic. */
export function campaignClicks(query: Query, prefix = '') {
  return query.whereNotNull(`${prefix}campaign`).where(`${prefix}campaign`, '!=', '').where(builder => builder.where(`${prefix}campaign_tracked`, true)
    .orWhere(`${prefix}campaign`, '!=', 'general'));
}
