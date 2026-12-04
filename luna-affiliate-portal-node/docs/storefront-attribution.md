# Tracked links and purchase attribution

Everyday referral links go directly to the storefront: `https://lunaandlux.com?ref=CODE`, using the assigned coupon code as the referral value. For example, a code `lance` produces `https://lunaandlux.com?ref=lance`. Affiliates can also share the coupon code itself. Direct storefront links do not pass through the portal click recorder.

Campaign links such as `https://affiliates.lunaandlux.com/r/ANNA/?campaign=instagram` record an eligible link open on your server, then redirect to Luna & Lux with the existing `ref=ANNA` parameter and campaign UTMs. This uses your existing Shopify discount/referral implementation; the portal does not create or change discounts.

Only links with an explicit valid campaign label record clicks or set a visitor cookie. Old `/r/CODE` links with no label (or an invalid label) redirect to `?ref=CODE` without a click ID or campaign UTMs. Historical unlabelled `general` traffic is excluded from campaign analytics; explicitly labelled campaigns, including a new campaign named `general`, remain included.

Campaign clicks work immediately after hosting the portal. Known crawler/social preview user agents, HEAD requests, explicit prefetches, and obvious bursts are excluded. Filtering is approximate: these are tracked link opens, not verified people. Estimated visitors use a random first-party portal cookie (30 days). Cookies cleared or blocked may inflate visitor counts; no raw IP, user agent, or buyer details are stored. Configure web/proxy access logs so they do not retain invite tokens or long-lived IP logs unnecessarily. Portal reporting is not identical to Shopify's session conversion report.

To match a click to a purchase, install the supplied `shopify/affiliate-click-attribution.liquid` snippet in the Shopify theme and render it once before `</body>` in `layout/theme.liquid`:

```liquid
{% render 'affiliate-click-attribution' %}
```

The snippet preserves `ll_click` and its associated `ref` across pages in the same browser tab, using session storage with a maximum age of 30 days. Session storage normally ends when that tab's session ends; this is not a persistent 30-day cross-device cookie. It writes `affiliate_click_id` to the current Shopify Ajax cart, never using an Admin API credential. A valid new click replaces the old click, and a different explicit referral clears a stale click. An expired or invalid stored click also clears the cart attribute even when the current URL has no `ref`. A small pending-clear marker retries failed clearing on the next page instead of silently leaving stale attribution.

The snippet uses Shopify's `{% javascript %}` tag, allowing the platform to load its component JavaScript without a blocking inline script. If your storefront requires consent before analytics storage, have your consent manager gate the JavaScript initializer before activating this snippet; a Liquid-only conditional is not a reliable runtime consent gate for bundled JavaScript. This package has not installed or published any theme changes.

Standard theme carts carry attributes into order custom attributes. A separate “Buy now” flow that creates its own Storefront API cart must also pass `{key: "affiliate_click_id", value: trackedClickId}` in its cart attributes. The existing campaign-page custom cart code needs that integration; the included snippet cannot guarantee it for carts created separately. Test standard add-to-cart and every accelerated/custom checkout path after installation.

For that custom-cart integration, read the `ll_affiliate_click` session-storage object and accept its `id` only when it is a valid UUID, its `code` matches the active referral code, and `expires` is in the future. Pass the code in the custom cart's `discountCodes` as well; adding a click attribute does not apply a customer discount. A `{clear: true}` record means there is no current click to copy. Keep customer discount attribution and click attribution consistent when switching affiliates.

This snippet deliberately never calls `preventDefault`, disables a button, waits on a form submission, or replaces an add-to-cart handler. Cart-attribute updates are best effort: navigating straight to checkout before the update finishes can leave a purchase unmatched to a click. That purchase can still earn commission from its actual coupon code. This snippet does not repair the separate campaign add-to-cart conflict found in the funnel audit.

The backend trusts the paid order's real Shopify discount code for commission ownership. A click ID alone never earns a commission. It matches a click only when it belongs to that same affiliate, precedes the order and is no older than30days. Purchases without a campaign remain code-attributed orders with full commission eligibility.

Dashboard campaign conversion = distinct campaign clicks in the selected window that led to at least one qualifying paid order / filtered clicks in that window. It is a click cohort metric, not order count divided by clicks and not Shopify site conversion. Campaign sales show qualifying paid orders matched to that click cohort. All-time earnings/payouts are separate from the dashboard date filter.

Do not publish the optional theme snippet until you have configured the portal, installed its Shopify app, and tested referral/coupon persistence on the storefront. No visitor-to-purchase claims can be made until the snippet/cart-attribute integration is enabled.
