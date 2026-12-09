"""Run the production audio-only capture and playback paths on a disposable GitHub-hosted Mac."""

import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def main():
    if not (
        sys.platform == "darwin"
        and os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    ):
        raise SystemExit("This audio check requires a disposable GitHub-hosted macOS runner.")

    target = "macos_audio_loopback"
    build = subprocess.run(
        [
            "cargo",
            "test",
            "--locked",
            "-p",
            "copilot-client",
            "--test",
            target,
            "--no-run",
            "--message-format=json-render-diagnostics",
        ],
        stdout=subprocess.PIPE,
        text=True,
        check=True,
    )
    [binary] = [
        item["executable"]
        for line in build.stdout.splitlines()
        if (item := json.loads(line)).get("reason") == "compiler-artifact"
        and item["target"]["name"] == target
        and item.get("executable")
    ]
    with tempfile.TemporaryDirectory(dir=os.environ["RUNNER_TEMP"]) as temporary:
        bundle = Path(temporary) / "CoRuby Audio Check.app"
        contents = bundle / "Contents"
        executable = contents / "MacOS" / "AudioCheck"
        executable.parent.mkdir(parents=True)
        shutil.copy2(binary, executable)
        # An independent test identity gets only the permissions macOS normally gives it.
        (contents / "Info.plist").write_bytes(
            plistlib.dumps(
                {
                    "CFBundleIdentifier": "com.coruby.test.audio-roundtrip",
                    "CFBundleName": "CoRuby Audio Check",
                    "CFBundleExecutable": executable.name,
                    "CFBundlePackageType": "APPL",
                    "CFBundleVersion": "1",
                    "NSScreenCaptureUsageDescription": "Verify the generated test tone.",
                    "NSAudioCaptureUsageDescription": "Verify the generated test tone.",
                }
            )
        )
        subprocess.run(["codesign", "--force", "--sign", "-", bundle], check=True)
        result = subprocess.run(
            [executable, "--ignored", "--exact", "real_output_tone", "--nocapture"],
            stdout=subprocess.PIPE,
            text=True,
            timeout=85,
        )
        print(result.stdout, end="", flush=True)
        result.check_returncode()
        outcomes = [line for line in result.stdout.splitlines() if line.startswith("AUDIO_SMOKE_")]
        if len(outcomes) != 1:
            raise RuntimeError("No unique round-trip outcome was reported")
        outcome = outcomes[0]
        if outcome.startswith("AUDIO_SMOKE_UNAVAILABLE:"):
            print(f"::notice::{outcome}")
        elif not outcome.startswith("AUDIO_SMOKE_VERIFIED:"):
            raise RuntimeError(outcome)
        if path := os.environ.get("GITHUB_STEP_SUMMARY"):
            with Path(path).open("a", encoding="utf-8") as summary:
                print(outcome, file=summary)


if __name__ == "__main__":
    main()
