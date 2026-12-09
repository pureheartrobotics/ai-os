from __future__ import annotations

import os
from pathlib import Path


def _default_data_dir() -> Path:
    # charm/server/charm_agent/config.py → charm/data
    return Path(__file__).resolve().parents[2] / "data"


class Settings:
    def __init__(self) -> None:
        self.deepseek_api_key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
        self.deepseek_base = os.environ.get(
            "DEEPSEEK_BASE_URL", "https://api.deepseek.com"
        ).rstrip("/")
        self.model = os.environ.get("CHARM_MODEL", "deepseek-flash")
        self.voice_id = os.environ.get("CHARM_VOICE_ID", "stella")
        self.data_dir = Path(
            os.environ.get("CHARM_DATA_DIR", str(_default_data_dir()))
        )
        self.enable_web_tools = os.environ.get("CHARM_WEB_TOOLS", "1") != "0"
        self.local_token = os.environ.get("CHARM_LOCAL_TOKEN", "").strip()


settings = Settings()
