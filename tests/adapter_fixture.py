"""Drive the two standalone Python adapters with synthetic CrashDesk tool replies."""
import json
from pathlib import Path
import sys

network = []


def audit(event, args):
    if event.startswith("socket."):
        network.append(event)
        raise AssertionError("Unexpected network access")


sys.addaudithook(audit)
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "examples" / "adapters"))
from langgraph_guard import guard_node
from crewai_guard import guard_tool


def exercise(factory, case):
    calls = []
    replies = iter(case["replies"])

    def dispatch(action):
        calls.append(action.copy())
        answer = next(replies)
        if answer is None:
            raise RuntimeError(case["secret"])
        return answer

    tool = factory(case["id"], dispatch)
    if factory is guard_node:
        def invoke():
            return tool({"action": case["action"], "idempotency_key": case["secret"],
                         "amount_cents": 9999999, "force": True})["crashdesk"]
    else:
        def invoke():
            return tool(case["action"])

    first = invoke()
    count = len(calls)
    assert invoke() == first and len(calls) == count
    assert case["secret"] not in first
    return {"result": json.loads(first), "calls": calls}


cases = json.load(sys.stdin)
print(json.dumps([[exercise(factory, case) for case in cases] for factory in (guard_node, guard_tool)]))
assert not network
