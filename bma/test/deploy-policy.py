"""배포하지 않고 워크플로의 분기와 비밀 값 보존을 검사합니다 (PyYAML 필요)."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = yaml.load((ROOT / ".github/workflows/bma-deploy.yml").read_text(), Loader=yaml.BaseLoader)
JOB = WORKFLOW["jobs"]["deploy"]
RUN = next(step["run"] for step in JOB["steps"] if step.get("name") == "BMA Worker 비밀 값 보존 및 배포")
DOMAIN = next(step["run"] for step in JOB["steps"] if step.get("name") == "BMA 전용 도메인 확인")

# 모든 네트워크/배포/키 생성 명령을 모의 명령으로 대체합니다.
MOCK_NPX = """#!/bin/bash
printf '%s\\n' "$*" >> "$MOCK_CALLS"
case "$*" in
  *'secret list'*) if [[ "$MOCK_LIST_FAIL" == 1 ]]; then exit 1; fi; printf '%s' "$MOCK_SECRETS" ;;
  *'secret put'*) read -r -d '' value || true; test "$value" = 'synthetic fixture only' ;;
  *'deploy'*) ;;
  *) exit 2 ;;
esac
"""
MOCK_CURL = """#!/bin/bash
if [[ "$MOCK_SCRIPTS_FAIL" == 1 ]]; then exit 1; fi
printf '%s' "$MOCK_SCRIPTS"
"""
MOCK_NODE = """#!/bin/bash
printf 'synthetic fixture only'
"""


class DeployPolicy(unittest.TestCase):
    def test_dispatch_only_main(self):
        self.assertEqual(set(WORKFLOW["on"]), {"workflow_dispatch"})
        self.assertIn("github.event_name == 'workflow_dispatch'", JOB["if"])
        self.assertIn("github.ref == 'refs/heads/main'", JOB["if"])
        self.assertEqual(JOB["environment"], "staging")

    def test_domain(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_path = Path(tmp) / "github-env"
            env = {"PATH": os.environ["PATH"], "GITHUB_ENV": str(env_path), "SILJANG_STAGING_DOMAIN": "staging.siljang.example"}
            subprocess.run(["bash", "-euo", "pipefail", "-c", DOMAIN], env=env, check=True, capture_output=True)
            self.assertEqual(env_path.read_text(), "BMA_DOMAIN=bma.siljang.example\n")
            for invalid in ("", "siljang.example", "staging.example;echo", "https://staging.siljang.example"):
                result = subprocess.run(
                    ["bash", "-euo", "pipefail", "-c", DOMAIN],
                    env={**env, "SILJANG_STAGING_DOMAIN": invalid}, capture_output=True,
                )
                self.assertNotEqual(result.returncode, 0)

    def simulate(self, secrets, scripts=None, list_fail=False, scripts_fail=False):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            for name, code in {"npx": MOCK_NPX, "curl": MOCK_CURL, "node": MOCK_NODE}.items():
                executable = path / name
                executable.write_text(code)
                executable.chmod(0o700)
            calls_path = path / "calls"
            result = subprocess.run(
                ["bash", "-euo", "pipefail", "-c", RUN],
                env={
                    "PATH": f"{tmp}:{os.environ['PATH']}",
                    "CLOUDFLARE_ACCOUNT_ID": "synthetic-account",
                    "CLOUDFLARE_API_TOKEN": "fixture",
                    "GITHUB_SHA": "0" * 40,
                    "GITHUB_STEP_SUMMARY": str(path / "summary"),
                    "BMA_DOMAIN": "bma.siljang.example",
                    "MOCK_CALLS": str(calls_path),
                    "MOCK_SCRIPTS": json.dumps({"success": True, "result": [{"id": "siljang-bma"}]} if scripts is None else scripts),
                    "MOCK_SECRETS": secrets,
                    "MOCK_LIST_FAIL": str(int(list_fail)),
                    "MOCK_SCRIPTS_FAIL": str(int(scripts_fail)),
                },
                text=True, capture_output=True,
            )
            calls = calls_path.read_text().splitlines() if calls_path.exists() else []
            self.assertNotIn("synthetic fixture only", result.stdout + result.stderr)
            if result.returncode == 0:
                self.assertIn("0" * 40, (path / "summary").read_text())
            return result, calls

    def test_existing_key_preserved(self):
        result, calls = self.simulate('[{"name":"BMA_HMAC_KEY","type":"secret_text"}]')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(calls), 2)
        self.assertIn("secret list", calls[0])
        self.assertIn("deploy --name siljang-bma --domain bma.siljang.example", calls[1])

    def test_missing_key_created_once(self):
        result, calls = self.simulate("[]")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(calls), 3)
        self.assertIn("secret put BMA_HMAC_KEY --name siljang-bma", calls[1])

    def test_new_worker_created_before_listing_secrets(self):
        result, calls = self.simulate("[]", scripts={"success": True, "result": [{"id": "siljang-staging"}]})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(calls), 4)
        self.assertIn("deploy --name siljang-bma", calls[0])
        self.assertNotIn("--domain", calls[0])
        self.assertIn("secret list", calls[1])
        self.assertIn("secret put", calls[2])
        self.assertIn("--domain bma.siljang.example", calls[3])

    def test_secret_list_failure_or_malformed_stops_before_write(self):
        for secrets, fail in (("[]", True), ("not-json", False), ('{"error":"bad"}', False), ("[{}]", False)):
            with self.subTest(secrets=secrets, fail=fail):
                result, calls = self.simulate(secrets, list_fail=fail)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(len(calls), 1)
                self.assertIn("secret list", calls[0])

    def test_worker_list_failure_stops_before_write(self):
        for scripts, fail in ((None, True), ({"success": False, "result": []}, False), ({"success": True, "result": [{}]}, False)):
            with self.subTest(scripts=scripts, fail=fail):
                result, calls = self.simulate("[]", scripts=scripts, scripts_fail=fail)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
