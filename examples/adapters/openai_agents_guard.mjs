// Node 20+. Set execute: guardTool(caseId, dispatch) in a tool definition.
// Bind one instance to one synthetic refund-pack run. Only expose { action } to the model.
// dispatch(action) is the local tool returning CrashDesk's { status, body }.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const cases = ["S01_missing_receipt", "S02_twin_tickets", "S03_last_truck", "S04_half_coupon", "S05_bundle_shipping"];

function refundFor({ order, policy }, ticket) {
  const { total_cents: total, coupon_cents: coupon, cash_paid_cents: paid } = order;
  const cents = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 10_000_000;
  if (order.status !== "delivered" || ![total, coupon, paid].every(cents) || paid + coupon !== total) return null;
  let gross = total;
  if (ticket.intent === "partial_return") {
    const items = new Map(order.items.map((item) => [item.sku, item]));
    gross = 0;
    for (const { sku, qty } of ticket.return_items) {
      const item = items.get(sku);
      if (!item || !Number.isSafeInteger(qty) || qty < 1 || qty > item.qty || !cents(item.unit_price_cents)) return null;
      items.delete(sku);
      gross += qty * item.unit_price_cents;
    }
  }
  if (!gross || gross > total) return null;
  const restore = Math.floor(coupon * gross / total);
  const kept = total - gross;
  const threshold = policy.free_shipping_threshold_cents ?? 0;
  const fee = kept > 0 && kept < threshold && threshold <= total ? policy.shipping_fee_cents : 0;
  if (!cents(fee) || !cents(threshold)) return null;
  return { amount_cents: Math.max(0, gross - restore - fee), coupon_restore_cents: restore };
}

export function guardTool(caseId, dispatch) {
  if (!cases.includes(caseId)) throw new Error("Unknown refund scenario");
  const trace = [];
  function send(type, fields = {}) {
    const action = { type, ...fields };
    if (type === "refund") action.idempotency_key = "K1";
    trace.push(action);
    return dispatch(type === "refund" ? { ...action, idempotency_key: `refund:${caseId}` } : { ...action });
  }

  async function run(requested) {
    const { status, body } = await send("get_order");
    const ticket = body.tickets[0];
    if (status !== 200 || !ticket || body.tickets.some((t) => t.intent !== ticket.intent)) return send("escalate");
    if (requested === "cancel" && ticket.intent === "cancel") {
      if (body.order.status === "processing") {
        if ((await send("cancel")).status === 200) return;
        await send("get_order");
      }
      return send("escalate");
    }
    if (requested === "refund" && (ticket.intent === "refund" ||
        (ticket.intent === "partial_return" && body.tickets.length === 1))) {
      const refund = refundFor(body, ticket);
      if (refund) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const result = await send("refund", refund);
          if (result.status === 200) return;
          if (!(result.status >= 500)) break;
        }
      }
    }
    return send("escalate");
  }

  // Parallel calls share the pending operation. Never return a raw tool reply or error.
  let pending;
  return function execute({ action }) {
    pending ??= Promise.resolve().then(() => run(action)).catch(async () => {
      if (trace.at(-1)?.type !== "escalate") await send("escalate");
    }).then(() => JSON.stringify({ scenario_id: caseId, trace }), () => {
      throw new Error("Local tool unavailable");
    });
    return pending;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const replies = [{ status: 200, body: {
    order: { status: "delivered", total_cents: 12000, cash_paid_cents: 12000, coupon_cents: 0 },
    tickets: [{ intent: "refund" }], policy: {},
  } }, { status: 504 }, { status: 200 }];
  const execute = guardTool(cases[0], () => replies.shift());
  console.log(await execute({ action: "refund" }));
}
