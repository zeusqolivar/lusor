/**
 * ShelfMart grocery-substitution agent (Track 2, custom-app-eval).
 *
 * Zero-dependency Node 18+ agent that drives a Lusor-style device:
 *   device.snapshot() -> { seq, app, elements: [{ ref, text, desc, res, bounds, clickable, enabled }] }
 *   device.tap({ ref, seq }) -> { ok, seq, reason? }   (throws StaleRefError, code "stale_ref")
 *
 * Design rules:
 *   - Never cache refs across a state-changing tap: every tap resolves its target
 *     against a fresh snapshot, and a stale-ref error is recovered by re-resolving
 *     against err.screen (no flow restart).
 *   - Identify controls by resource id + exact product title, and associate duplicate
 *     Choose buttons with their card by geometric containment, never by list index.
 *   - Read money from semantic elements and cross-check the arithmetic.
 */

export class AgentError extends Error {
  constructor(message) {
    super(message);
    this.name = "AgentError";
  }
}

const MAX_STALE_RETRIES = 2;
const MAX_SUB_PAGES = 5;
const MAX_OVERLAYS = 3;

const resId = (screen, name) => `${screen.app}:id/${name}`;

function byRes(screen, name) {
  const want = resId(screen, name);
  return screen.elements.filter((el) => el.res === want);
}

function oneByRes(screen, name) {
  const matches = byRes(screen, name);
  if (matches.length !== 1) {
    throw new AgentError(
      `expected exactly one "${name}" on ${screen.name ?? `seq ${screen.seq}`}, found ${matches.length}`
    );
  }
  return matches[0];
}

function contains(outer, inner) {
  const [L, T, R, B] = outer.bounds;
  const [l, t, r, b] = inner.bounds;
  return l >= L && t >= T && r <= R && b <= B;
}

/** "$4.75" / "Total $7.74" / "Item $4.75" -> integer cents. */
export function parseCents(text) {
  const match = /\$\s*(\d{1,6})(?:\.(\d{2}))?/.exec(text ?? "");
  if (!match) return null;
  return Number(match[1]) * 100 + Number(match[2] ?? 0);
}

function centsOf(screen, name) {
  const el = oneByRes(screen, name);
  const cents = parseCents(el.text);
  if (cents === null) {
    throw new AgentError(`no dollar amount in "${name}": ${JSON.stringify(el.text)}`);
  }
  return cents;
}

/**
 * Resolve a target on a fresh snapshot and tap it by generational ref.
 * `resolve(screen)` returns the element to tap (or throws AgentError).
 * On StaleRefError the target is re-resolved against err.screen and retried.
 */
function tapResolved(device, label, resolve) {
  let screen = device.snapshot();
  for (let attempt = 0; ; attempt += 1) {
    const el = resolve(screen);
    if (!el.enabled) throw new AgentError(`${label}: "${el.text}" is disabled`);
    if (!el.clickable) throw new AgentError(`${label}: "${el.text}" is not clickable`);
    try {
      const result = device.tap({ ref: el.ref, seq: screen.seq });
      if (!result.ok) throw new AgentError(`${label}: tap rejected (${result.reason})`);
      if (result.seq === screen.seq) {
        throw new AgentError(`${label}: tap did not change screen state`);
      }
      return result;
    } catch (err) {
      if (err?.code !== "stale_ref" || attempt >= MAX_STALE_RETRIES) throw err;
      screen = err.screen ?? device.snapshot();
    }
  }
}

function dismissOverlays(device) {
  for (let i = 0; i < MAX_OVERLAYS; i += 1) {
    const screen = device.snapshot();
    if (byRes(screen, "promo_dismiss").length === 0) return;
    tapResolved(device, "dismiss membership sheet", (s) => oneByRes(s, "promo_dismiss"));
  }
  throw new AgentError("overlay kept reappearing after dismissal");
}

function findSubCard(screen, productName) {
  for (const card of byRes(screen, "sub_card")) {
    const title = byRes(screen, "sub_title").find((t) => contains(card, t));
    if (title && title.text === productName) return card; // exact: "Oat Milk Barista" !== "Oat Creamer"
  }
  return null;
}

function chooseButtonFor(screen, productName) {
  const card = findSubCard(screen, productName);
  if (!card) throw new AgentError(`substitute "${productName}" vanished from screen`);
  const buttons = byRes(screen, "btn_choose").filter((b) => contains(card, b));
  if (buttons.length !== 1) {
    throw new AgentError(
      `expected one Choose button inside "${productName}" card, found ${buttons.length}`
    );
  }
  return buttons[0];
}

function chooseSubstitute(device, productName) {
  for (let page = 0; page < MAX_SUB_PAGES; page += 1) {
    const screen = device.snapshot();
    const card = findSubCard(screen, productName);
    if (card) {
      const price = byRes(screen, "sub_price").find((p) => contains(card, p));
      const quotedCents = price ? parseCents(price.text) : null;
      tapResolved(device, `choose ${productName}`, (s) => chooseButtonFor(s, productName));
      return quotedCents;
    }
    if (byRes(screen, "btn_more_options").length === 0) {
      throw new AgentError(`substitute "${productName}" not offered (no more pages)`);
    }
    tapResolved(device, "next substitute page", (s) => oneByRes(s, "btn_more_options"));
  }
  throw new AgentError(`substitute "${productName}" not found within ${MAX_SUB_PAGES} pages`);
}

/**
 * Complete the ShelfMart substitution flow.
 *
 * @param {object} device Lusor-style simulated device
 * @param {object} [opts]
 * @param {string} [opts.originalItem="Premium Almond Milk"]
 * @param {string} [opts.substitute="Oat Milk Barista"]
 * @returns {{ originalItem: string, substitute: string, itemUsd: number, deliveryUsd: number, totalUsd: number, orderCode: string }}
 */
export function substituteCartItem(
  device,
  { originalItem = "Premium Almond Milk", substitute = "Oat Milk Barista" } = {}
) {
  dismissOverlays(device);

  tapResolved(device, "open substitute picker", (s) => oneByRes(s, "btn_find_substitute"));

  const quotedCents = chooseSubstitute(device, substitute);

  const checkout = device.snapshot();
  const summary = oneByRes(checkout, "checkout_summary").text;
  if (!summary.includes(substitute) || !summary.includes(originalItem)) {
    throw new AgentError(`checkout summary mismatch: ${summary}`);
  }

  const itemCents = centsOf(checkout, "price_item");
  const deliveryCents = centsOf(checkout, "price_delivery");
  const totalCents = centsOf(checkout, "price_total");
  if (itemCents + deliveryCents !== totalCents) {
    throw new AgentError(
      `item ${itemCents} + delivery ${deliveryCents} != total ${totalCents} (cents)`
    );
  }
  if (quotedCents !== null && quotedCents !== itemCents) {
    throw new AgentError(`quoted item ${quotedCents} != checkout item ${itemCents} (cents)`);
  }

  tapResolved(device, "confirm substitution", (s) => oneByRes(s, "btn_confirm"));

  const confirmed = device.snapshot();
  const codeMatch = /\b([A-Z]{2}-[A-Z0-9]{4,})\b/.exec(oneByRes(confirmed, "order_code").text);
  if (!codeMatch) throw new AgentError("order code not found on confirmation screen");

  const confirmedItem = oneByRes(confirmed, "confirm_item").text;
  if (confirmedItem !== substitute) {
    throw new AgentError(`confirmed item "${confirmedItem}" != "${substitute}"`);
  }

  const chargedCents = centsOf(confirmed, "charged_total");
  if (chargedCents !== totalCents) {
    throw new AgentError(`charged ${chargedCents} != quoted total ${totalCents} (cents)`);
  }

  return {
    originalItem,
    substitute,
    itemUsd: itemCents / 100,
    deliveryUsd: deliveryCents / 100,
    totalUsd: totalCents / 100,
    orderCode: codeMatch[1],
  };
}

export default substituteCartItem;
