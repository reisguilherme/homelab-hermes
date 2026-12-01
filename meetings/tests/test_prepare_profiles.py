import importlib.util
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest


def prepare_module():
    script = Path("/opt/homeserver/prepare.py")
    if not script.is_file():
        script = Path(__file__).resolve().parents[2] / "docker/meetings/prepare.py"
    spec = importlib.util.spec_from_file_location("meetings_prepare", script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def existing_worker():
    return {
        "description": "Perfil mantido pelo operador",
        "display": {"language": "pt"},
        "model": {"default": "other", "provider": "other", "api_mode": "other", "context_length": 8192},
        "agent": {"max_turns": 90, "run_budget_seconds": 999, "reasoning_effort": "low"},
        "security": {"allow_lazy_installs": True, "redact_secrets": False, "audit_label": "local"},
        "plugins": {"enabled": ["advanced-delegation"], "auto_update_check_hours": 0},
        "context": {"engine": "custom", "note": "local"},
        "skills": {"inline_shell": True, "write_approval": True},
        "toolsets": ["terminal", "file"],
        "platform_toolsets": {"cli": ["file"], "whatsapp": ["terminal"], "api_server": ["media"]},
        "mcp_servers": {"example": {"url": "http://example.invalid"}},
    }


class WorkerProfileTests(unittest.TestCase):
    def test_managed_fields_and_operator_metadata(self):
        prepare = prepare_module()
        config = prepare.reconcile_worker_config(existing_worker())
        self.assertEqual(config["description"], "Perfil mantido pelo operador")
        self.assertEqual(config["display"], {"language": "pt"})
        self.assertEqual(config["agent"]["reasoning_effort"], "low")
        self.assertEqual((config["agent"]["max_turns"], config["agent"]["run_budget_seconds"]), (12, 180))
        self.assertEqual(config["model"], {
            "default": "gpt-6-luna", "provider": "openai-api", "api_mode": "codex_responses", "context_length": 8192,
        })
        self.assertEqual(config["security"], {"allow_lazy_installs": False, "redact_secrets": True, "audit_label": "local"})
        self.assertEqual(config["mcp_servers"], {})
        self.assertEqual(config["toolsets"], ["todo"])
        self.assertEqual(config["platform_toolsets"]["cli"], ["todo"])
        self.assertEqual(config["platform_toolsets"]["whatsapp"], [])
        self.assertFalse(config["platform_toolsets"].get("api_server"))
        self.assertEqual(config["plugins"], {"enabled": [], "auto_update_check_hours": 0})
        self.assertEqual(config["context"], {"engine": "compressor", "note": "local"})
        self.assertEqual(config["skills"], {"inline_shell": False, "write_approval": True})
        self.assertEqual(prepare.reconcile_worker_config(config), config)

    @unittest.skipUnless(importlib.util.find_spec("hermes_yaml"), "executar na imagem Hermes")
    def test_restarts_preserve_files_comments_and_mtime(self):
        import hermes_yaml as yaml
        from hermes_cli.kanban_db_dispatch import _resolve_worker_cli_toolsets
        from utils.files import atomic_yaml_write

        prepare = prepare_module()
        with TemporaryDirectory() as temp:
            profile = Path(temp)
            target = profile / "config.yaml"
            atomic_yaml_write(target, existing_worker())
            soul = profile / "SOUL.md"
            soul.write_text("Identidade local", encoding="utf-8")
            prepare.prepare_worker_profile(profile)
            self.assertEqual(yaml.safe_load(target.read_text()), prepare.reconcile_worker_config(existing_worker()))
            self.assertEqual(_resolve_worker_cli_toolsets(str(profile)), ["todo"])
            self.assertEqual(soul.read_text(encoding="utf-8"), "Identidade local")
            with target.open("a", encoding="utf-8") as out:
                out.write("\n# comentário local\n")
            snapshot = target.read_bytes()
            mtime = target.stat().st_mtime_ns
            prepare.prepare_worker_profile(profile)
            self.assertEqual(target.read_bytes(), snapshot)
            self.assertEqual(target.stat().st_mtime_ns, mtime)
