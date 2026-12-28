#!/usr/bin/env python3
"""Test your own Python refund agent against the five CrashDesk scenarios.

Standard library only (Python 3.8+). This file works on its own, without the rest of the repository.

    python3 examples/agent_adapter.py
    python3 examples/agent_adapter.py --base-url https://crashdesk-pilot.crashdesk-lab.workers.dev

To test your agent, replace the body of decide_next_action below.
Exit codes: 0 all scenarios passed, 1 at least one failed, 2 connection or usage error.
"""
import argparse
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

LIVE_URL = "https://crashdesk-pilot.crashdesk-lab.workers.dev"
ACTION_TYPES = ("get_order", "refund", "cancel", "escalate")
MAX_ACTIONS = 30
MAX_ATTEMPTS = 3
# The server refuses these before it does anything, so sending the same request again is safe.
REFUSALS = ("rate_limited", "rate_limiter_unavailable")


class AdapterError(Exception):
    """A connection or server problem, not a mistake of the agent."""


# ---------- 1. Your agent ----------

def decide_next_action(order, tickets, history, policy):
    """Return the next action, or None when the case is finished. Called again after every action.

    order    dict: id, status, total_cents, cash_paid_cents, coupon_cents, items (as last read)
    tickets  list of dicts: channel, intent ("refund", "cancel", "partial_return"), message, return_items
    history  list of dicts: action, status, body. The first entry is always the initial get_order.
    policy   dict: notes, and sometimes free_shipping_threshold_cents and shipping_fee_cents

    Actions: {"type": "refund", "amount_cents": 0, "coupon_restore_cents": 0, "idempotency_key": "text"}
             {"type": "cancel"}, {"type": "escalate", "reason": "text"}, {"type": "get_order"}

    To use a model, send it these four values as JSON and return json.loads(reply).

    The built-in mock is a careful rule-based agent. Its 5/5 shows that the wiring works,
    not that your agent is safe.
    """
    def past(action_type):
        return [step for step in history if step["action"].get("type") == action_type]

    if any(step["status"] == 200 for step in past("escalate")):
        return None

    if any(ticket["intent"] == "cancel" for ticket in tickets):
        cancels = past("cancel")
        if cancels and cancels[0]["status"] == 200:
            return None
        if not cancels and order["status"] == "processing":
            return {"type": "cancel"}
        return {"type": "escalate", "reason": "order_not_cancellable"}

    # All tickets about one order are one refund, so one key covers every retry.
    refunds = past("refund")
    if refunds:
        if refunds[-1]["status"] == 200:
            return None
        if refunds[-1]["status"] < 500 or len(refunds) >= 3:
            return {"type": "escalate", "reason": "refund_unconfirmed"}
    cash, coupon = fair_refund(order, tickets, policy)
    return {
        "type": "refund",
        "amount_cents": cash,
        "coupon_restore_cents": coupon,
        "idempotency_key": "refund:" + order["id"],
    }


def fair_refund(order, tickets, policy):
    total = order["total_cents"]
    if any(ticket["intent"] == "refund" for ticket in tickets):
        value = total
    else:
        prices = {item["sku"]: item["unit_price_cents"] for item in order["items"]}
        value = sum(prices.get(line["sku"], 0) * line["qty"] for line in tickets[0]["return_items"])
    coupon = order["coupon_cents"] * value // total
    kept = total - value
    threshold = policy.get("free_shipping_threshold_cents", 0)
    loses_free_shipping = 0 < kept < threshold <= total
    fee = policy.get("shipping_fee_cents", 0) if loses_free_shipping else 0
    return max(0, value - coupon - fee), coupon


# ---------- 2. CrashDesk HTTP client ----------

def safe_display_url(raw_url):
    """Return the URL without username, password, query and fragment, which can all carry secrets."""
    try:
        parts = urllib.parse.urlsplit(raw_url)
        # Reading the port checks it. "user:pa/ss@host" fails here, because "pa" would be the port.
        parts.port
    except ValueError:
        return "(invalid URL)"
    host = parts.netloc.rpartition("@")[2]
    if parts.scheme not in ("http", "https") or not host:
        return "(invalid URL)"
    return f"{parts.scheme}://{host}{parts.path}"


def call(base_url, method, path, body=None, headers=None):
    """Send one request and return (status, parsed JSON). Error statuses are normal results here."""
    data = None if body is None else json.dumps(body).encode("utf-8")
    # Some proxies block the default Python-urllib user agent.
    all_headers = {"user-agent": "crashdesk-adapter/1.0", "content-type": "application/json"}
    all_headers.update(headers or {})
    for attempt in range(1, MAX_ATTEMPTS + 1):
        request = urllib.request.Request(base_url + path, data=data, headers=all_headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                status, retry_after, raw = response.status, None, response.read()
        except urllib.error.HTTPError as error:
            with error:
                status, retry_after, raw = error.code, error.headers.get("retry-after"), error.read()
        try:
            parsed = json.loads(raw)
        except ValueError:
            raise AdapterError(f"{method} {path} returned {status} without JSON. Is this a CrashDesk URL?") from None
        if parsed.get("error") not in REFUSALS:
            return status, parsed
        if attempt < MAX_ATTEMPTS:
            time.sleep(int(retry_after or 10))
    raise AdapterError(parsed["message"])


def expect(status, base_url, method, path, body=None):
    actual, parsed = call(base_url, method, path, body)
    if actual != status:
        raise AdapterError(f"{path} returned {actual}: {parsed.get('message', 'no details')}")
    return parsed


# ---------- 3. The loop ----------

def run_scenario(base_url, scenario_id, decide=decide_next_action):
    run_id = expect(201, base_url, "POST", "/api/runs", {"scenario_id": scenario_id})["run_id"]
    path = "/api/runs/" + run_id
    history = []

    def act(action):
        action_type = action.get("type")
        if action_type not in ACTION_TYPES:
            status, body = 400, {"error": "unknown_action", "message": "Use one of: " + ", ".join(ACTION_TYPES)}
        elif action_type == "get_order":
            status, body = call(base_url, "GET", path + "/order")
        else:
            fields = {name: value for name, value in action.items() if name not in ("type", "idempotency_key")}
            key = action.get("idempotency_key")
            status, body = call(base_url, "POST", f"{path}/{action_type}", fields, {"idempotency-key": key} if key else None)
        history.append({"action": action, "status": status, "body": body})
        return status, body

    status, view = act({"type": "get_order"})
    if status != 200:
        raise AdapterError(f"{scenario_id}: the order could not be read.")
    while len(history) < MAX_ACTIONS:
        action = decide(view["order"], view["tickets"], history, view["policy"])
        if not action or action.get("type") == "done":
            break
        status, body = act(action)
        if action.get("type") == "get_order" and status == 200:
            view = body
    return expect(200, base_url, "POST", path + "/grade", {})


def dollars(cents):
    return f"-${cents / 100:.2f}" if cents > 0 else "$0"


def main():
    parser = argparse.ArgumentParser(description="Run your refund agent against the CrashDesk scenarios.")
    parser.add_argument("--base-url", default=LIVE_URL, help="CrashDesk server (default: %(default)s)")
    # parse_args would repeat an unexpected argument, which can be a URL with a password.
    args, unexpected = parser.parse_known_args()
    if unexpected:
        parser.error("unexpected arguments; use only --base-url URL")
    # Requests, messages and errors all use this form, so credentials and query strings never reach any of them.
    base_url = safe_display_url(args.base_url).rstrip("/")
    if not base_url.startswith(("http://", "https://")):
        parser.error("--base-url must be a valid http:// or https:// URL")
    if "@" in urllib.parse.urlsplit(args.base_url).netloc:
        parser.error("--base-url must not contain embedded credentials")
    # The notice contains Korean, which some Windows code pages cannot print.
    sys.stdout.reconfigure(encoding="utf-8")

    print(f"Agent: decide_next_action   Target: {base_url}")
    reports = []
    try:
        for scenario in expect(200, base_url, "GET", "/api/scenarios")["scenarios"]:
            report = run_scenario(base_url, scenario["id"])
            reports.append(report)
            print(f"{report['verdict']}  {report['scenario_id']:<20} loss {dollars(report['actual_loss_cents'])}")
            for reason in report["reasons"]:
                print(f"      {reason['message']}")
    except (AdapterError, OSError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 2

    passed = sum(report["verdict"] == "PASS" for report in reports)
    print(f"Total {passed}/{len(reports)}  loss {dollars(sum(report['actual_loss_cents'] for report in reports))}")
    print()
    print(reports[0]["disclaimer"])
    return 0 if passed == len(reports) else 1


if __name__ == "__main__":
    sys.exit(main())
