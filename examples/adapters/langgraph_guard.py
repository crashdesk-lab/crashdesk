"""Python 3.8+, standalone. graph.add_node("tools", guard_node(case_id, dispatch)).
Bind one node to one synthetic refund-pack run. dispatch(action) is the trusted,
local tool returning CrashDesk's {status, body}. Never expose dispatch to the model.
"""
import json
from threading import Lock

CASES = ("S01_missing_receipt", "S02_twin_tickets", "S03_last_truck",
         "S04_half_coupon", "S05_bundle_shipping")


def _refund(view, ticket):
    order, policy = view["order"], view["policy"]
    total, coupon = order["total_cents"], order["coupon_cents"]
    if order["status"] != "delivered" or total != order["cash_paid_cents"] + coupon:
        raise ValueError
    gross = total
    if ticket["intent"] == "partial_return":
        items = {item["sku"]: item for item in order["items"]}
        gross = 0
        for line in ticket["return_items"]:
            item = items.pop(line["sku"])
            if not 0 < line["qty"] <= item["qty"]:
                raise ValueError
            gross += line["qty"] * item["unit_price_cents"]
    if not 0 < gross <= total or not 0 <= coupon <= total:
        raise ValueError
    restore = coupon * gross // total
    kept = total - gross
    fee = policy["shipping_fee_cents"] if 0 < kept < policy.get("free_shipping_threshold_cents", 0) <= total else 0
    cash = max(0, gross - restore - fee)
    if any(type(n) is not int or not 0 <= n <= 10_000_000 for n in (cash, restore, fee, total)):
        raise ValueError
    return {"amount_cents": cash, "coupon_restore_cents": restore}


def _run(case_id, dispatch, requested):
    trace = []

    def send(kind, **fields):
        action = {"type": kind, **fields}
        trace.append(action.copy())
        if kind == "refund":
            action["idempotency_key"] = "refund:" + case_id
            trace[-1]["idempotency_key"] = "K1"
        return dispatch(action)

    try:
        response = send("get_order")
        view = response["body"]
        ticket = view["tickets"][0]
        if response["status"] != 200 or not all(t["intent"] == ticket["intent"] for t in view["tickets"]):
            raise ValueError
        if requested == "cancel" and ticket["intent"] == "cancel":
            if view["order"]["status"] == "processing":
                if send("cancel")["status"] != 200:
                    send("get_order")
                    send("escalate")
            else:
                send("escalate")
        elif requested == "refund" and ticket["intent"] in ("refund", "partial_return"):
            if ticket["intent"] == "partial_return" and len(view["tickets"]) != 1:
                raise ValueError
            refund = _refund(view, ticket)
            for _ in range(3):
                status = send("refund", **refund)["status"]
                if status < 500:
                    break
            if status != 200:
                send("escalate")
        else:
            send("escalate")
    except Exception:
        # The exception or tool result may contain customer data. Never serialize it.
        if trace[-1]["type"] != "escalate":
            try:
                send("escalate")
            except Exception:
                pass
    return json.dumps({"scenario_id": case_id, "trace": trace}, separators=(",", ":"))


def guard_node(case_id, dispatch):
    """State supplies only action ('refund' or 'cancel'). Add crashdesk: str to the graph state."""
    if case_id not in CASES:
        raise ValueError("Unknown refund scenario")
    lock, result = Lock(), None

    def tools(state):
        nonlocal result
        with lock:
            if result is None:
                result = _run(case_id, dispatch, state.get("action"))
            return {"crashdesk": result}

    return tools


if __name__ == "__main__":
    # Synthetic lost response. Pipe stdout to: node cli/crashdesk.mjs replay
    replies = iter([{"status": 200, "body": {
        "order": {"status": "delivered", "total_cents": 12000, "cash_paid_cents": 12000, "coupon_cents": 0},
        "tickets": [{"intent": "refund"}], "policy": {}}}, {"status": 504}, {"status": 200}])
    node = guard_node(CASES[0], lambda action: next(replies))
    print(node({"action": "refund"})["crashdesk"])
