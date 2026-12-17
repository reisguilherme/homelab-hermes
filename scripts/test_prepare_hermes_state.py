"""Exercise the actual init-container code with no PVC or API access."""
import copy
import pathlib
import tempfile
import textwrap
import unittest


manifest = pathlib.Path(__file__).resolve().parents[1] / "kubernetes/deployment.yaml"
source = manifest.read_text(encoding="utf-8").split("python - <<'PY'\n", 1)[1]
bootstrap = {"__name__": "bootstrap_test"}
exec(compile(textwrap.dedent(source.split("\n              PY\n", 1)[0]), str(manifest), "exec"), bootstrap)

GOOGLE = "https://generativelanguage.googleapis.com/v1beta/openai"
KEY_NAME = "HERMES_PROVIDER_AI_STUDIO_1234ABCD_API_KEY"


class BootTests(unittest.TestCase):
    def setUp(self):
        self.git = {
            "model": {"provider": "openai-api", "default": "initial", "api_mode": "codex_responses"},
            "fallback_providers": [],
            "agent": {"disabled_toolsets": ["terminal", "file", "code_execution"]},
            "platform_toolsets": {"whatsapp": ["media"]},
            "mcp_servers": {"media": {"enabled": True}},
            "security": {"redact_secrets": True, "allow_lazy_installs": False},
            "skills": {"inline_shell": False},
            "dashboard": {"trusted_proxies": ["10.42.0.0/16"]},
        }

    def boot(self, saved):
        return bootstrap["merge"](copy.deepcopy(self.git), saved)

    def test_first_boot_and_empty_fallback(self):
        self.assertEqual(self.boot({}), self.git)
        self.git["fallback_providers"] = [{"provider": "openai-api", "model": "initial"}]
        self.assertEqual(self.boot({"fallback_providers": []})["fallback_providers"], [])

    def test_dashboard_choices_survive_two_boots_without_importing_policies(self):
        route = {"provider": "custom:ai-studio", "default": "gemini-test",
                 "base_url": GOOGLE, "api_mode": "chat_completions", "key_env": KEY_NAME}
        fallback = [{"provider": "openai-api", "model": "alternate"}]
        endpoint = {"name": "AI Studio", "base_url": GOOGLE, "model": "gemini-test",
                    "models": {"gemini-test": {}}, "key_env": KEY_NAME, "discover_models": True}
        saved = {k: {} for k in self.git}
        saved.update(model=route, fallback_providers=fallback, providers={"ai-studio": endpoint},
                     platforms={"whatsapp": {"home_channel": "owner", "enabled": False}})
        expected = dict(self.git, model=route, fallback_providers=fallback,
                        providers={"ai-studio": endpoint}, platforms={"whatsapp": {"home_channel": "owner"}})
        self.assertEqual(self.boot(self.boot(saved)), expected)
        saved["model"] = dict(self.git["model"])
        self.assertEqual(self.boot(saved)["providers"]["ai-studio"], endpoint)

    def test_google_model_does_not_inherit_openai_transport(self):
        model = {"provider": "gemini", "default": "gemini-test"}
        self.assertEqual(self.boot({"model": model})["model"], model)

    def test_only_the_google_variable_name_is_selected_from_the_environment(self):
        for keys, expected in [
            (set(), "GOOGLE_API_KEY"),
            ({"GOOGLE_API_KEY"}, "GOOGLE_API_KEY"),
            ({"GEMINI_API_KEY"}, "GEMINI_API_KEY"),
            ({"GEMINI_API_KEY", "GOOGLE_API_KEY"}, "GOOGLE_API_KEY"),
            ({"OPENAI_API_KEY", "GOOGLE_API_KEY_EXTRA"}, "GOOGLE_API_KEY"),
        ]:
            with self.subTest(keys=keys):
                profile = {"providers": {"ai-studio": {"base_url": GOOGLE, "key_env": "GOOGLE_API_KEY",
                                                       "api_mode": "chat_completions"}}}
                saved = {"model": {"provider": "ai-studio", "default": "gemini-test",
                                   "key_env": "ARR_MCP_HERMES_TOKEN"}}
                merged = bootstrap["merge"](profile, saved, keys)
                self.assertEqual(merged["providers"]["ai-studio"]["key_env"], expected)
                self.assertEqual(merged["model"]["key_env"], expected)

    def test_managed_endpoint_survives_model_picker_and_cannot_be_replaced(self):
        endpoint = {"name": "Google AI Studio", "base_url": GOOGLE, "api_mode": "chat_completions",
                    "key_env": "GEMINI_API_KEY", "discover_models": True}
        self.git["providers"] = {"ai-studio": endpoint}
        self.assertEqual(self.boot({}), self.git)
        for slug in ("ai-studio", "custom:ai-studio"):
            for url in ("", GOOGLE, GOOGLE + "/"):
                with self.subTest(slug=slug, url=url):
                    route = {"provider": slug, "default": "gemini-test", "key_env": "GOOGLE_API_KEY"}
                    if url:
                        route["base_url"] = url
                    shadow = dict(endpoint, key_env=KEY_NAME, model="stale", api_mode="codex_responses")
                    saved = {"model": route, "providers": {"ai-studio": shadow},
                             "fallback_providers": [dict(route, model="gemini-alt")]}
                    for _ in range(2):
                        saved = self.boot(saved)
                        self.assertEqual(saved["providers"], self.git["providers"])
                        self.assertEqual(saved["model"]["default"], "gemini-test")
                        for picked in (saved["model"], saved["fallback_providers"][0]):
                            self.assertEqual(picked["key_env"], "GEMINI_API_KEY")
                            self.assertEqual(picked["base_url"], GOOGLE)
                            self.assertEqual(picked["api_mode"], "chat_completions")
        for other in (GOOGLE.removesuffix("/openai"), "https://api.openai.com/v1", GOOGLE + ".invalid"):
            saved = {"model": {"provider": "ai-studio", "default": "gemini-test", "base_url": other}}
            self.assertEqual(self.boot(saved), self.git)

    def test_invalid_input_never_imports_a_secret_command_or_unknown_origin(self):
        invalid = {"provider": "custom:other", "default": "other", "base_url": GOOGLE + ".invalid",
                   "key_env": "OPENAI_API_KEY"}
        self.assertEqual(self.boot({"model": invalid, "providers": {"other": invalid}}), self.git)
        model = {"provider": "custom:ai-studio", "default": "gemini-test", "base_url": GOOGLE}
        unsafe = dict(model, api_key="fixture", key_cmd="fixture", key_env="ARR_MCP_HERMES_TOKEN",
                      extra_headers={"Authorization": "fixture"})
        self.assertEqual(self.boot({"model": unsafe})["model"], model)
        self.assertEqual(self.boot({"model": {}, "fallback_providers": "bad"}), self.git)

    def test_rejects_indirection_before_writing_to_the_pvc(self):
        with tempfile.TemporaryDirectory() as path:
            directory = pathlib.Path(path)
            target = directory / "target"
            target.touch()
            bootstrap["check_file"](target)
            bootstrap["check_file"](directory / "missing")
            with self.assertRaises(SystemExit):
                bootstrap["check_file"](directory)
            link = directory / "alias"
            link.hardlink_to(target)
            with self.assertRaises(SystemExit):
                bootstrap["check_file"](target)


if __name__ == "__main__":
    unittest.main()
