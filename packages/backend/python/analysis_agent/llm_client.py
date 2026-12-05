"""Optional Ollama / OpenAI-compatible JSON client (stdlib only)."""

from __future__ import annotations

from dataclasses import dataclass, field
import json
from pathlib import Path
import re
from typing import Any
import urllib.error
from urllib.parse import urlsplit
import urllib.request

from .loopback_http import open_model_url


def _parse_env_file(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    result: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        clean_key = key.strip()
        clean_val = val.strip().strip('"').strip("'")
        if clean_key:
            result[clean_key] = clean_val
    return result


def strip_thinking_blocks(raw: str) -> str:
    cleaned = re.sub(r"<think>[\s\S]*?</think>", "", raw, flags=re.IGNORECASE)
    cleaned = re.sub(r"^\s*<think>[\s\S]*?(?=\{)", "", cleaned, flags=re.IGNORECASE)
    return cleaned.strip()


def extract_json_object(raw_content: str) -> dict[str, Any] | None:
    trimmed = strip_thinking_blocks(raw_content)
    if not trimmed:
        return None
    fenced = re.search(r"```(?:json)?\s*([\s\S]*?)```", trimmed, flags=re.IGNORECASE)
    candidate = fenced.group(1).strip() if fenced else trimmed
    try:
        parsed = json.loads(candidate)
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        start = candidate.find("{")
        end = candidate.rfind("}")
        if start != -1 and end > start:
            try:
                parsed = json.loads(candidate[start : end + 1])
                return parsed if isinstance(parsed, dict) else None
            except Exception:
                return None
        return None


def _default_url_for_provider(provider: str) -> str:
    if provider == "lmstudio":
        return "http://127.0.0.1:1234/v1"
    return "http://127.0.0.1:11434/v1"


@dataclass
class OllamaJsonClient:
    base_url: str = "http://127.0.0.1:11434/v1"
    model_id: str = "qwen2.5:7b"
    api_key: str = field(default="", repr=False)

    @classmethod
    def from_workspace_env(cls, workspace_root: Path, brain_dir: Path | None = None) -> OllamaJsonClient | None:
        config_dir = brain_dir.parent if brain_dir is not None else workspace_root / ".data"
        try:
            config = json.loads((config_dir / "model-config.json").read_text(encoding="utf-8"))
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            return None
        else:
            if not isinstance(config, dict):
                return None
            provider, model_id = config.get("provider"), config.get("modelId")
            if provider == "fallback" or model_id == "local-leader-twin":
                return None
            base_url, api_key = config.get("baseUrl"), config.get("apiKey", "")
            if (
                isinstance(base_url, str) and base_url.strip()
                and isinstance(model_id, str) and model_id.strip() and isinstance(api_key, str)
            ):
                return cls(base_url=base_url.strip().rstrip("/"), model_id=model_id.strip(), api_key=api_key)
            return None

        env = {
            **_parse_env_file(workspace_root / ".env"),
            **_parse_env_file(workspace_root / ".data" / "model.env"),
        }
        provider = env.get("WORKBENCH_MODEL_PROVIDER", "").lower()
        default_url = _default_url_for_provider(provider)
        base_url = env.get("WORKBENCH_MODEL_URL", default_url).rstrip("/")
        model_id = env.get("WORKBENCH_MODEL_ID", "qwen2.5:7b")
        if provider == "fallback" or model_id == "local-leader-twin":
            return None
        api_key = (
            env.get("WORKBENCH_MODEL_API_KEY", "")
            or env.get("DEEPSEEK_API_KEY", "")
            or env.get("OPENAI_API_KEY", "")
        )
        return cls(base_url=base_url, model_id=model_id, api_key=api_key)

    def is_available(self, timeout: float = 1.5) -> bool:
        root = self.base_url.rstrip("/").removesuffix("/chat/completions")
        try:
            req = urllib.request.Request(f"{root}/models", method="GET")
            if self.api_key:
                req.add_header("Authorization", f"Bearer {self.api_key}")
            with open_model_url(req, timeout=timeout) as resp:
                return 200 <= resp.status < 300
        except Exception:
            return False

    def complete_json(
        self,
        system_prompt: str,
        user_prompt: str,
        timeout: float = 35.0,
    ) -> dict[str, Any] | None:
        base = self.base_url.rstrip("/")
        endpoint = base if base.endswith("/chat/completions") else f"{base}/chat/completions"
        is_qwen3 = "qwen3" in self.model_id.lower()
        effective_system = f"{system_prompt}\n/no_think" if is_qwen3 else system_prompt

        def _post(use_response_format: bool) -> dict[str, Any] | None:
            payload: dict[str, Any] = {
                "model": self.model_id,
                "temperature": 0.1,
                "stream": False,
                "messages": [
                    {"role": "system", "content": effective_system},
                    {"role": "user", "content": user_prompt},
                ],
            }
            if urlsplit(endpoint).hostname == "api.deepseek.com":
                payload["thinking"] = {"type": "disabled"}
            if use_response_format:
                payload["response_format"] = {"type": "json_object"}
            body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            req = urllib.request.Request(
                endpoint,
                data=body_bytes,
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            if self.api_key:
                req.add_header("Authorization", f"Bearer {self.api_key}")
            with open_model_url(req, timeout=timeout) as resp:
                blob = resp.read(512 * 1024 + 1)
                if len(blob) > 512 * 1024:
                    return None
                body = json.loads(blob.decode("utf-8"))
                choices = body.get("choices", [{}])
                content = choices[0].get("message", {}).get("content", "")
                result = extract_json_object(str(content))
                return None if self.api_key and self.api_key in json.dumps(result, ensure_ascii=False) else result

        try:
            return _post(True)
        except urllib.error.HTTPError as err:
            if err.code == 400:
                try:
                    return _post(False)
                except Exception:
                    return None
            return None
        except Exception:
            return None
