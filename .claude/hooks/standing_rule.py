#!/usr/bin/env python3
"""Shows the project's standing rule to every Claude session and every sub-agent when it starts.

Some sub-agents do not read AGENTS.md, so the rule is given to them here. The text is in ../standing-rule.md.
"""
import json
import pathlib
import sys

try:
    event = json.load(sys.stdin).get("hook_event_name")
except ValueError:
    event = None
rule = (pathlib.Path(__file__).resolve().parent.parent / "standing-rule.md").read_text(encoding="utf-8")
print(json.dumps({"hookSpecificOutput": {"hookEventName": event or "SessionStart", "additionalContext": rule}}))
