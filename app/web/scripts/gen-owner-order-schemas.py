#!/usr/bin/env python3
"""Extract OpenAPI response contracts for the owner screens."""
import json
import subprocess
from pathlib import Path
import yaml

root = Path(__file__).resolve().parents[3]
all_schemas = yaml.safe_load((root / "api/openapi.yaml").read_text())["components"]["schemas"]
selected = {}

def collect(value):
    if isinstance(value, dict):
        if "$ref" in value:
            add(value["$ref"].rsplit("/", 1)[-1])
        for child in value.values():
            collect(child)
    elif isinstance(value, list):
        for child in value:
            collect(child)

def add(name):
    if name not in selected:
        selected[name] = all_schemas[name]
        collect(selected[name])

def ts(value):
    if "$ref" in value:
        return value["$ref"].rsplit("/", 1)[-1]
    if "anyOf" in value and "type" not in value:
        return " | ".join(ts(child) for child in value["anyOf"])
    if "enum" in value:
        return " | ".join(json.dumps(child, ensure_ascii=False) for child in value["enum"])
    kind = value["type"]
    if isinstance(kind, list):
        return " | ".join(ts({**value, "type": child}) for child in kind)
    if kind == "object":
        return "{ " + "; ".join(f"{key}{'' if key in value.get('required', []) else '?'}: {ts(child)}" for key, child in value["properties"].items()) + " }"
    if kind == "array":
        return f"({ts(value['items'])})[]"
    return {"string":"string", "integer":"number", "number":"number", "boolean":"boolean","null":"null"}[kind]

for name in ("Order", "OrderCommandResult", "ShopCancelInput", "ShopCancelResult", "PaymentRequestList", "ReconciliationInput", "ReconciliationResult", "RefundPreview", "RefundInput", "Refund", "RefundResult", "RefundSentInput", "ChangeDecisionInput", "ChangeDecisionResult", "ProductionDay", "ProductionResult", "ProductionMarkInput", "HandoverInput", "IssueReport", "CompensationInput", "Handoff", "HandoffAnswerInput", "IssueFromHandoffInput", "Portfolio", "PortfolioInput", "PortfolioResult", "ReviewList"):
    add(name)
out = root / "app/web/src"
schema = out / "owner-order-schemas.json"
types = out / "owner-order-types.ts"
schema.write_text(json.dumps(selected, ensure_ascii=False, indent=2, sort_keys=True) + "\n")
types.write_text("// Generated from api/openapi.yaml by gen-owner-order-schemas.py.\n" + "\n".join(f"export type {name} = {ts(value)};" for name, value in selected.items()) + "\n")
subprocess.run([str(root / "app/node_modules/.bin/biome"), "format", "--write", str(schema), str(types)], cwd=root / "app", check=True)
