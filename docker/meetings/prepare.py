"""Configure the meetings release after the existing state bootstrap, as the Hermes UID."""
import os
from pathlib import Path

def reconcile_worker_config(current):
    """Keep operator metadata while taking ownership of worker permissions and budgets."""
    if not isinstance(current, dict):
        raise ValueError("Expected a YAML mapping at the worker profile root")
    result = dict(current)
    managed_sections = {
        "model": {"provider": "openai-api", "default": "gpt-6-luna", "api_mode": "codex_responses"},
        "agent": {"max_turns": 12, "run_budget_seconds": 180},
        "security": {"allow_lazy_installs": False, "redact_secrets": True},
        "plugins": {"enabled": []},
        "context": {"engine": "compressor"},
        "skills": {"inline_shell": False},
    }
    for name, managed in managed_sections.items():
        section = current.get(name)
        if section is None or (name == "model" and isinstance(section, str)):
            section = {}
        if not isinstance(section, dict):
            raise ValueError(f"Expected a YAML mapping at worker profile field {name}")
        result[name] = {**section, **managed}

    # These values are capability grants. Merging a legacy platform override or
    # an existing MCP table would keep tools removed from the managed allowlist.
    result["toolsets"] = ["todo"]
    platforms = current.get("platform_toolsets") or {}
    if not isinstance(platforms, dict):
        raise ValueError("Expected a YAML mapping at worker profile field platform_toolsets")
    result["platform_toolsets"] = {name: [] for name in platforms}
    result["platform_toolsets"].update({"cli": ["todo"], "whatsapp": []})
    result["mcp_servers"] = {}
    return result


def prepare_worker_profile(profile):
    import hermes_yaml as yaml
    from utils.files import atomic_yaml_write

    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = profile / "config.yaml"
    if target.is_symlink():
        raise ValueError(f"Refusing to replace a symlinked worker config: {target}")
    current = yaml.safe_load(target.read_text(encoding="utf-8")) if target.exists() else {}
    desired = reconcile_worker_config({} if current is None else current)
    if desired != current:
        atomic_yaml_write(target, desired)


def main():
    import hermes_yaml as yaml
    from hermes_cli import kanban_db
    from hermes_cli.profiles import get_profile_dir
    from utils.files import atomic_yaml_write

    home = Path(os.environ["HERMES_HOME"])
    (home / "cache" / "parakeet-stt").mkdir(parents=True, exist_ok=True)
    plugins = home / "plugins"
    plugins.mkdir(exist_ok=True)
    bundled = Path("/opt/homeserver/plugins/parakeet-stt")
    link = plugins / "parakeet-stt"
    if not link.is_symlink() and not link.exists():
        link.symlink_to(bundled, target_is_directory=True)
    if link.resolve(strict=True) != bundled:
        raise RuntimeError("An unmanaged parakeet-stt plugin is installed")

    config_file = home / "config.yaml"
    config = yaml.safe_load(config_file.read_text())
    enabled = config["plugins"]["enabled"]
    if "parakeet-stt" not in enabled:
        enabled.append("parakeet-stt")
    config["stt"] = {"enabled": True, "provider": "parakeet", "language": "pt"}
    config["kanban"] = {
        "dispatch_in_gateway": True,
        "dispatch_interval_seconds": 60,
        "auto_decompose": False,
        "review_dispatch": False,
        "auto_subscribe_on_create": False,
        "failure_limit": 2,
        "dispatch_profiles": ["spec-writer", "research-helper"],
    }
    atomic_yaml_write(config_file, config)
    for name in config["kanban"]["dispatch_profiles"]:
        prepare_worker_profile(get_profile_dir(name))
    for slug in ("homelab", "personal"):
        if not kanban_db.board_exists(slug):
            kanban_db.create_board(slug, name={"homelab": "Homelab", "personal": "Pessoal"}[slug])


if __name__ == "__main__":
    main()
