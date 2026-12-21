# Custom app eval notes: ShelfMart grocery substitution (`zeusqolivar`)

## App and flow

- **App:** ShelfMart (`com.example.shelfmart`), a fictional grocery delivery app.
- **Goal:** Replace unavailable **Premium Almond Milk** with **Oat Milk Barista**, then return the fee breakdown and order code.
- **Screens (6):** cart with ShelfMart+ membership sheet → cart → substitutes page 1 → substitutes page 2 → checkout review → order confirmed.

Expected result on the base fixture:

```json
{ "originalItem": "Premium Almond Milk", "substitute": "Oat Milk Barista",
  "itemUsd": 4.75, "deliveryUsd": 2.99, "totalUsd": 7.74, "orderCode": "SM-6418F" }
```

## Failure modes modeled (all 6)

| Trap | Where | What goes wrong for a naive agent |
| --- | --- | --- |
| `overlay_modal` | seq 1 | The ShelfMart+ sheet intercepts every tap until **Not now** is tapped. **Start free trial** is a penalized upsell, not a dismissal. |
| `scroll_pagination` | seq 3 → 4 | Oat Milk Barista is not on the first substitute page; the agent must tap **More options** to find it. |
| `disabled_control` | seq 3 | Oat Milk Original is listed with "Out of stock" and a disabled **Choose** button. |
| `stale_ref` | seq 3 → 4 | **More options** replaces the list and shifts every `eN`; a ref cached on seq 3 throws `stale_ref` on seq 4. |
| `duplicate_label` | seq 4 | Every card has an identical **Choose** button. The first enabled one belongs to **Oat Creamer**, not Barista. |
| `price_parsing` | seq 5 | Checkout shows a strike-through `$5.49`, a `$0.15/oz` unit rate, and `You save $0.74` before the real item, delivery, and total. |

## Agent strategy (`solution.mjs`)

- **No cached refs.** Every tap goes through `tapResolved(device, label, resolve)`: take a fresh snapshot, resolve the target, then tap `{ ref, seq }`. If a `stale_ref` error still occurs, the target is re-resolved against `err.screen` and retried without restarting the flow.
- **Overlay first.** If a `promo_dismiss` control is on screen, the agent taps it and checks again (bounded loop). It never touches `promo_accept`.
- **Pagination.** The agent looks for the target product on the current page and follows `btn_more_options` until it appears, up to 5 pages.
- **Card-scoped duplicates.** The agent finds the `sub_card` whose `sub_title` is an *exact* match for the requested substitute, then takes the single `btn_choose` whose bounds lie inside that card. Disabled buttons cause an error instead of a tap.
- **Semantic money parsing.** Amounts are read by resource ID (`price_item`, `price_delivery`, `price_total`, `charged_total`) and handled as integer cents. The agent checks that item + delivery = total, that the price quoted on the substitute card matches checkout, and that the charged amount matches the total.
- Every tap must succeed and change `seq`, so a silently rejected tap can't go unnoticed.

## Test (`test.mjs`)

`test.mjs` contains a zero-dependency simulated device with Lusor-style generational refs. Internal fixture fields (`next`, `penalty`, `onModal`, `group`) are stripped from snapshots, so the agent only sees standard element fields. The test runs in three parts:

1. **Trap self-checks** prove each declared trap really fires on the fixture: the modal intercepts taps, the upsell is penalized, Barista is missing from page 1, the disabled tap is rejected, a cached ref throws `stale_ref`, the bare `Choose` selector is ambiguous, and the first `$` on checkout is the strike-through price.
2. **Base run** checks the exact transitions `1→2→3→4→5→6`, no rejected/stale taps, no penalties, the final seq 6, and every field of the result.
3. **Shifted run** builds a mutated fixture:
   - inserts banners on seq 3 and seq 4, so refs are renumbered;
   - **swaps the Oat Creamer and Oat Milk Barista cards on screen** (bounds and reading order), so the right Choose moves and is now first;
   - changes every price and the order code (`$5.25 + $3.25 = $8.50`, `SM-9021K`).

   It then re-asserts the same checks against the new values.

## Data anonymization

The app, products, prices, and order codes are all fictional. The fixture contains no personal data.
