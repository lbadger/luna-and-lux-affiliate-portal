# Referral codes and everyday links

Affiliates share their assigned coupon code or a direct link such as `https://lunaandlux.com?ref=ANNA`. The store handles any referral-code persistence and discount application. The portal does not create Shopify discounts.

Commission ownership comes from the actual Shopify discount code on an order. The portal synchronizes orders, computes eligible merchandise sales and commissions, and retains order and ledger history in DynamoDB.

Campaign creation, link click collection, visitor cookies, campaign reports and click-to-order matching have been removed. Previously shared `/r/CODE` URLs still redirect to the store with `ref=CODE`; all supplied query parameters are ignored and these redirects write no analytics or sessions.

The former `affiliate-click-attribution.liquid` snippet has been removed from this repository and is not required. It was never deployed to the Shopify theme by this project. If separately installed, remove its render/include call and snippet from that theme. Existing `affiliate_click_id` cart attributes are ignored by the portal.

Legacy click documents and existing order fields are retained only for database backup/restore compatibility. They are not collected, queried for reports, matched to incoming orders, or exposed in the portal. Existing sales, commissions, payouts and account records remain intact.
