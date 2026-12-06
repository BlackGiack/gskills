from pathlib import Path

target = Path("lib/mock")
target.mkdir(exist_ok=True)
(target / "mock.go").write_text("package mock\nconst Minimum = 1\n")
