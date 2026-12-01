import contextlib
import json
import os
from datetime import datetime, timedelta, timezone
import itertools
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET

from common import APPS, REPO, backend_pid, directory
import connectivity

CALENDAR_START = ("01-authentication", "02-calendar-management")
CONVERSATION_JOURNEYS = frozenset(("07-conversation-first-message", "08-conversation-replies", "09-conversation-reader"))
# Each smoke profile creates the state its existing persistence checks require.
SMOKE_CALENDAR = (("calendar", "smoke/03-events"),)
SMOKE_MAIL = (("mail", "01-unlock-and-draft"), ("mail", "smoke/02-delivery-and-reader"),
              ("mail", "07-conversation-first-message"), ("mail", "sign-out"))
SMOKE = {"calendar": (("calendar", "smoke/01-authentication"),) + SMOKE_CALENDAR,
         "mail": (("calendar", "smoke/01-authentication"),) + SMOKE_MAIL,
         "": (("calendar", "smoke/01-authentication"),) + SMOKE_CALENDAR + SMOKE_MAIL}
# Maestro 2.12.0's iOS driver startup and per-call timeout classes, and the fixed call names its DriverTimeout message can carry.
STARTUP_TIMEOUT_CLASS = "xcuitest.installer.LocalXCTestInstaller$IOSDriverTimeoutException"
CALL_TIMEOUT_CLASS = "maestro.MaestroException$DriverTimeout"
DRIVER_CALLS = frozenset(("deviceInfo", "eraseText", "inputText", "isDarkModeEnabled", "isKeyboardVisible", "isScreenStatic", "longPress",
                          "pressKey", "setDarkMode", "setLocation", "setOrientation", "setPermissions", "snapshot", "swipe", "takeScreenshot", "tap"))
# Maestro 2.12.0 flushes its session log per record (`HH:mm:ss.SSS [LEVEL] logger.method: message`); these loggers and markers are fixed in its source.
LOG_RECORD = re.compile(r"\d\d:\d\d:\d\d\.\d{3} \[ *[A-Z]+\] (\S+)\.[^.\s:]+: ")
INSTALLER_LOGGER = "xcuitest.installer.LocalXCTestInstaller"
INSTALLER_MARKERS = {"runnerAlreadyRunning": "UI Test runner already running, returning",
                     "runnerInstallStarted": "[Start] Install XCUITest runner on ",
                     "runnerInstallDone": "[Done] Install XCUITest runner on ",
                     "xcodebuildStarted": "[Start] Running XcUITest with `xcodebuild test-without-building`",
                     "xcodebuildDone": "[Done] Running XcUITest with `xcodebuild test-without-building`",
                     "driverResponded": "[Done] Perform XCUITest driver status check on "}
PROGRESS_LOG_BYTES = 16 * 1024 * 1024
PROGRESS_LOG_LINES = 400_000


def mail_http_failures(content):
    failures = []
    for event in content.split("Mail API request failed")[1:51]:
        event = event[:500]
        operation = re.search(r'''["']?operation["']?\s*:\s*["'](config|account-status|bootstrap|append-encryption|vault-backup|directory|token)["']''', event)
        status = re.search(r'''["']?statusCode["']?\s*:\s*([1-5]\d\d)\b''', event)
        if operation and status:
            failures.append({"operation": operation[1], "statusCode": int(status[1])})
    return failures


def capture_mail_http_failures(platform, device, target):
    command = (["xcrun", "simctl", "spawn", device["id"], "log", "show", "--info", "--style", "json", "--last", "15m", "--predicate", 'eventMessage CONTAINS "Mail API request failed"']
               if platform == "ios" else ["adb", "-s", device["id"], "logcat", "-d", "-t", "1000", "ReactNativeJS:W", "*:S"])
    result = {"available": False, "failures": []}
    try:
        response = subprocess.run(command, capture_output=True, text=True, timeout=20, check=False)
        if response.returncode == 0:
            content = response.stdout
            if not isinstance(content, str):
                raise ValueError("Unavailable device log")
            if platform == "ios":
                content = "\n".join(event.get("eventMessage", "") for event in json.loads(content) if isinstance(event, dict))
            result = {"available": True, "failures": mail_http_failures(content)}
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    target.write_text(json.dumps(result, indent=2))


def maestro_environment():
    maestro_home = directory() / "private/maestro-home"
    maestro_home.mkdir(exist_ok=True)
    options = os.environ.get("JAVA_TOOL_OPTIONS", "")
    return {**os.environ, "MAESTRO_CLI_NO_ANALYTICS": "1", "JAVA_TOOL_OPTIONS": f'{options} -Duser.home="{maestro_home}"'.strip()}


def agenda_anchor_date(fixture_path):
    return (datetime.fromtimestamp(fixture_path.stat().st_mtime, timezone.utc) - timedelta(days=7)).date()


def agenda_anchor_label(fixture_path):
    anchor = agenda_anchor_date(fixture_path)
    return f"{anchor.strftime('%B')} {anchor.day}, {anchor.year}"


def failure_content(log, report=None):
    content = log.read_text(errors="replace")[-32768:]
    if report and report.is_file():
        try:
            for failure in ET.parse(report).getroot().iter():
                if failure.tag in ("failure", "error"):
                    content = (failure.get("type", "") + " " + failure.get("message", "") + " " + (failure.text or ""))[-32768:] + "\n" + content
        except (OSError, ET.ParseError):
            pass
    return content


def failure_kind(log, report=None):
    content = failure_content(log, report)
    if "AppCrash" in content:
        return "app-crash"
    if "DeviceUnreachableException" in content:
        return "driver-connection"
    if any(marker in content for marker in ("process main thread busy", "Your app is doing heavy work on the main/UI thread")):
        return "app-main-thread-busy"
    if any(marker in content for marker in ("Timed out while evaluating UI query", "Your app screen might be too complex")):
        return "ax-query-timeout"
    if any(marker in content for marker in ("the app is not running", "The app is not running", "App not running during")):
        return "app-not-running"
    if any(marker in content for marker in ("kAXError", "failed, because of unknown reason")):
        return "driver-ax-error"
    if any(marker in content for marker in ("TimeoutException", "DEADLINE_EXCEEDED", "OperationTimeout", "Maestro driver timed out")):
        return "driver-timeout"
    if any(marker in content for marker in ("Connection refused", "Failed to connect to", "UNAVAILABLE: io exception", "DeviceServerDiedException")):
        return "driver-connection"
    if "Assertion is false" in content:
        return "assertion"
    if any(marker in content for marker in ("Element not found", "No visible element found")):
        return "selector"
    return "maestro-failure"


def trace_entries(traces):
    if traces.is_symlink():
        return
    for source in sorted(traces.rglob("commands.json")):
        if source.is_symlink() or not source.resolve().is_relative_to(traces.resolve()):
            continue
        try:
            entries = json.loads(source.read_text()) if source.stat().st_size <= 8 * 1024 * 1024 else None
        except (OSError, ValueError):
            continue
        if isinstance(entries, list):
            yield source, entries


def collect_reader_timings(traces):
    measurements = []
    observed = set()
    for _, entries in trace_entries(traces):
        tap = None
        for entry in entries:
            try:
                metadata = entry["metadata"]
                timestamp, duration = metadata["timestamp"], metadata["duration"]
                if metadata["status"] != "COMPLETED" or type(timestamp) is not int or type(duration) is not int or timestamp <= 0 or not 0 <= duration <= 1_200_000:
                    continue
                command = metadata.get("evaluatedCommand", entry.get("command", {}))
                if "tapOnElement" in command.keys():
                    tap = timestamp
                assertion = command["assertConditionCommand"]
                budget = assertion.get("timeout")
                visible = assertion["condition"]["visible"]
                body_wait = assertion.get("label") == "Wait for the expanded message body" or visible.get("idRegex") == "mail-message-text"
                if not body_wait or budget not in ("5000", "10000") or tap is None:
                    continue
            except (AttributeError, KeyError, TypeError):
                continue
            opening = timestamp + duration - tap
            if not 0 <= opening <= 1_200_000 or (timestamp, duration) in observed:
                continue
            observed.add((timestamp, duration))
            measurements.append({"opening": len(measurements) + 1, "tapToBodyMs": opening, "bodyAssertionMs": duration, "bodyWaitBudgetMs": int(budget)})
    return measurements


def failed_trace_step(traces):
    failed = None
    for source, entries in trace_entries(traces):
        tap_finished = None
        for step, entry in enumerate(entries, start=1):
            if not isinstance(entry, dict) or not isinstance(entry.get("metadata"), dict):
                continue
            metadata = entry["metadata"]
            command = entry.get("command", {})
            timestamp, duration = metadata.get("timestamp"), metadata.get("duration")
            duration_valid = type(duration) is int and 0 <= duration <= 1_200_000
            timestamp_valid = type(timestamp) is int and timestamp > 0
            if isinstance(command, dict) and any(kind.removesuffix("Command") == "tapOnElement" for kind in command) and metadata.get("status") == "COMPLETED":
                tap_finished = timestamp + duration if timestamp_valid and duration_valid else None
            if metadata.get("status") != "FAILED":
                continue
            if not isinstance(command, dict) or not command:
                continue
            kind = next(iter(command)).removesuffix("Command")
            if kind in ("runFlow", "repeat", "retry"):
                continue
            sequence = metadata.get("sequenceNumber")
            step = sequence + 1 if type(sequence) is int and 0 <= sequence < 1_200_000 else step
            if failed is None or step >= failed[1]:
                gap = timestamp - tap_finished if timestamp_valid and tap_finished is not None else None
                failed = (source, step, command, metadata, kind, duration if duration_valid else None,
                          gap if gap is not None and 0 <= gap <= 1_200_000 else None)
    return failed


def has_class(content, name):
    # A whole class token only: a longer identifier, nested class or enclosing package is a different class.
    return re.search(rf"(?<![\w$.]){re.escape(name)}(?![\w$]|\.[\w$])", content) is not None


def driver_timeout_details(content, reason):
    if reason != "driver-timeout":
        return None, None
    if has_class(content, STARTUP_TIMEOUT_CLASS) or "iOS driver not ready in time" in content:
        return "startup", None
    call = re.search(r"Maestro driver timed out during (\S{1,64}) call(?![\w$])", content)
    if call or has_class(content, CALL_TIMEOUT_CLASS):
        return "call", call.group(1) if call and call.group(1) in DRIVER_CALLS else "other"
    return "other", None


def failure_details(log, report, traces, reason, exit_code=None):
    content = failure_content(log, report)
    # The generic pattern truncates nested classes (MaestroException$DriverTimeout) and skips the xcuitest package, so known timeouts come first.
    known = next((name for name in (STARTUP_TIMEOUT_CLASS, CALL_TIMEOUT_CLASS) if has_class(content, name)), None)
    exception = re.search(r"\b((?:maestro|java|javax|io|org|com|kotlin)\.(?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*(?:Exception|Error))\b", content)
    timeout_kind, timeout_call = driver_timeout_details(content, reason)
    details = {"reason": reason, "exceptionType": known or (exception.group(1)[:200] if exception else None), "command": None, "step": None,
               "assertionTarget": None, "exitCode": exit_code, "commandDurationMs": None, "msSincePreviousTap": None, "commandTimeoutMs": None,
               "driverTimeoutKind": timeout_kind, "driverTimeoutCall": timeout_call}
    failed = failed_trace_step(traces)
    if failed is None:
        return details
    _, step, command, metadata, kind, duration, gap = failed
    commands = {"launchApp", "clearState", "tapOnElement", "inputText", "eraseText", "pressKey", "assertCondition", "scrollUntilVisible",
                "waitForAnimationToEnd", "takeScreenshot", "swipe", "hideKeyboard", "evalScript"}
    details.update(command=kind if kind in commands else "other", step=step, commandDurationMs=duration, msSincePreviousTap=gap)
    assertion = command.get("assertConditionCommand", command.get("assertCondition"))
    if kind == "assertCondition" and isinstance(assertion, dict):
        encoded = json.dumps(assertion)
        for selector, target in (("(q|Q)", "software-keyboard"), ("sign-in-email", "sign-in-email"), ("Welcome back", "sign-in-screen")):
            if selector in encoded:
                details["assertionTarget"] = target
                break
        evaluated = metadata.get("evaluatedCommand", command)
        if isinstance(evaluated, dict):
            condition = evaluated.get("assertConditionCommand", evaluated.get("assertCondition"))
            timeout = condition.get("timeout") if isinstance(condition, dict) else None
            if isinstance(timeout, str) and len(timeout) <= 7 and timeout.isascii() and timeout.isdecimal():
                timeout = int(timeout)
            if type(timeout) is int and 0 <= timeout <= 1_200_000:
                details["commandTimeoutMs"] = timeout
    return details


def linked(path, private):
    # Any link below the private root, even one resolving inside it, could point a read at another invocation's files.
    try:
        parts = path.relative_to(private).parts
    except ValueError:
        return True
    return any((private / Path(*parts[:index])).is_symlink() for index in range(1, len(parts) + 1))


def only_directory(parent, private):
    # Exactly one real folder is this invocation's; none is proven absent, and anything else is unknown.
    try:
        if linked(parent, private):
            return None, "unavailable"
        if not parent.exists():
            return None, "missing"
        if not parent.is_dir():
            return None, "unavailable"
        entries = list(itertools.islice(parent.iterdir(), 17))
        if len(entries) > 16 or any(entry.is_symlink() for entry in entries):
            return None, "unavailable"
        folders = [entry for entry in entries if entry.is_dir()]
    except OSError:
        return None, "unavailable"
    return (folders[0], "found") if len(folders) == 1 else (None, "missing" if not folders else "unavailable")


def log_records(path, private):
    try:
        if linked(path, private):
            return "unavailable", []
        if not path.exists():
            return "missing", []
        if not path.is_file():
            return "unavailable", []
        with path.open("rb") as log:
            data = log.read(PROGRESS_LOG_BYTES + 1)
    except OSError:
        return "unavailable", []
    text, status = data[:PROGRESS_LOG_BYTES], "complete"
    if len(data) > PROGRESS_LOG_BYTES or not text.endswith(b"\n"):
        # A cap or a killed writer can cut the last record, so only whole lines are read and nothing after them is proven absent.
        text, status = text[:text.rfind(b"\n") + 1], "truncated" if text else "complete"
    try:
        lines = text.decode("utf-8").splitlines()
    except UnicodeDecodeError:
        return "unavailable", []
    records = []
    for index, line in enumerate(lines):
        if index >= PROGRESS_LOG_LINES:
            status = "truncated"
            break
        match = LOG_RECORD.match(line)
        if match:
            records.append([match.group(1), line[match.end():], line])
        elif records:
            # A multi-line message continues its record; the console listener's status word ends its last line.
            records[-1][2] = line
    # Text without a single recognizable record is an unknown format, not proof that nothing happened.
    return (status, records) if records or not data.strip() else ("unavailable", [])


def maestro_progress(state, traces):
    private = directory() / "private"
    session, found = only_directory(state / "maestro/tests", private)
    status, records = log_records(session / "maestro.log", private) if session else ("missing" if found == "missing" else "unavailable", [])
    complete = status == "complete"
    def seen(value):
        # A truncated or unreadable log proves only what it shows, never an absence.
        return True if value else (False if complete else None)
    progress = {"sessionLog": status}
    installer = [message for logger, message, _ in records if logger == INSTALLER_LOGGER]
    for key, marker in INSTALLER_MARKERS.items():
        progress[key] = seen(any(message.startswith(marker) for message in installer))
    progress["flowStarted"] = seen(any(logger == "maestro.cli.runner.TestSuiteInteractor" and message.lstrip().startswith("Running flow ")
                                       for logger, message, _ in records))
    run, found = only_directory(traces, private)
    flow, found = only_directory(run, private) if run else (None, found)
    progress["flowDirectory"] = found
    for key, name in (("flowLog", "logs/maestro.log"), ("commandsJson", "commands.json")):
        try:
            target = flow / name if flow else None
            progress[key] = (False if found == "missing" else None) if target is None else (None if linked(target, private) else target.is_file())
        except OSError:
            progress[key] = None
    ends = [last for logger, _, last in records if logger == "maestro.cli.runner.CliConsoleListener"]
    progress["commandsStarted"] = sum(last.endswith(" RUNNING") for last in ends) if complete else None
    progress["commandsFinished"] = sum(last.endswith((" COMPLETED", " FAILED", " SKIPPED", " WARNED")) for last in ends) if complete else None
    progress["lastCommandOpen"] = bool(ends) and ends[-1].endswith(" RUNNING") if complete else None
    # The furthest stage the private evidence proves, not where the journey was guaranteed to stop.
    stages = (("flow-ended", progress["commandsJson"]), ("inside-command", progress["lastCommandOpen"]),
              ("between-commands", bool(progress["commandsStarted"])), ("flow-setup", progress["flowStarted"] or found == "found"),
              ("driver-channel", progress["runnerAlreadyRunning"] or progress["runnerInstallDone"] or progress["xcodebuildDone"]),
              ("driver-install", progress["runnerInstallStarted"]), ("before-driver", complete))
    progress["furthestStage"] = next((stage for stage, proven in stages if proven), None)
    return progress


def run_maestro(command, environment, log, timeout):
    # A new session puts Maestro and its host children, such as xcodebuild, in one group that a timeout or interruption stops together.
    process = subprocess.Popen(command, cwd=REPO, env=environment, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    try:
        return process.wait(timeout=timeout)
    except BaseException:
        # Only an unreaped leader still reserves its group id; after a normal wait that id may name an unrelated group.
        if process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()
        raise


def capture_failure_screenshot(platform, device, name):
    root = directory()
    target = root / f"artifacts/screenshots/native/{name}.png"
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        with (root / f"private/{name}-native-screenshot.log").open("wb") as log:
            if platform == "ios":
                completed = subprocess.run(["xcrun", "simctl", "io", device["id"], "screenshot", "--type=png", str(target)],
                                           check=False, timeout=15, stdout=subprocess.DEVNULL, stderr=log)
            else:
                sdk = os.environ.get("ANDROID_HOME", os.environ.get("ANDROID_SDK_ROOT"))
                adb = str(Path(sdk) / "platform-tools/adb") if sdk else "adb"
                with target.open("wb") as screenshot:
                    completed = subprocess.run([adb, "-s", device["id"], "exec-out", "screencap", "-p"],
                                               check=False, timeout=15, stdout=screenshot, stderr=log)
        if completed.returncode != 0:
            target.unlink(missing_ok=True)
            print(f"Native failure screenshot unavailable: {name}", flush=True)
    except (OSError, subprocess.TimeoutExpired):
        target.unlink(missing_ok=True)
        print(f"Native failure screenshot unavailable: {name}", flush=True)


def sanitized_hierarchy(node, fixture, hidden=False):
    attributes = node.get("attributes", {})
    if not isinstance(attributes, dict):
        attributes = {}
    identifier = str(attributes.get("resource-id", "")).lower()
    hidden = hidden or "password" in identifier or attributes.get("password") in (True, "true")
    hidden = hidden or "securetext" in f'{attributes.get("class", "")} {attributes.get("className", "")}'.lower()
    names = ("resource-id", "bounds", "class", "className") if hidden else (
        "resource-id", "bounds", "class", "className", "text", "title", "accessibilityText", "hintText", "value",
    )
    exported = {}
    for key in names:
        value = attributes.get(key)
        if not isinstance(value, str):
            continue
        for secret in fixture.values():
            if isinstance(secret, str) and secret:
                value = value.replace(secret, "[redacted]")
        exported[key] = value[:512]
    result = {"attributes": exported}
    for key in ("checked", "selected", "enabled", "focused", "clickable"):
        if isinstance(node.get(key), bool):
            result[key] = node[key]
    children = node.get("children", [])
    if isinstance(children, list):
        result["children"] = [sanitized_hierarchy(child, fixture, hidden) for child in children if isinstance(child, dict)]
    return result


def export_failed_step_hierarchy(traces, fixture, name, details):
    failed = failed_trace_step(traces)
    if failed is None or failed[1] != details["step"]:
        return False
    source, step = failed[:2]
    matched = None
    candidates = [source.parent / "screen-hierarchy" / f"step-{step:03d}.json"]
    candidates.extend(sorted((source.parent / "screen-hierarchy").glob(f"step-{step:03d}-*.json")))
    for candidate in candidates:
        try:
            if candidate.is_symlink() or not candidate.is_file() or not candidate.resolve().is_relative_to(source.parent.resolve()):
                continue
            if candidate.stat().st_size > 8 * 1024 * 1024:
                continue
        except OSError:
            continue
        matched = candidate
        break
    if matched is None:
        return False
    try:
        tree = json.loads(matched.read_text())
        if not isinstance(tree, dict) or not (isinstance(tree.get("attributes"), dict) or isinstance(tree.get("children"), list)):
            return False
        target = directory() / "artifacts/hierarchy"
        target.mkdir(exist_ok=True)
        (target / f"{name}.json").write_text(json.dumps(sanitized_hierarchy(tree, fixture), indent=2))
        return True
    except (OSError, ValueError, RecursionError):
        return False


def capture_failure_hierarchy(tool, device, fixture, name, environment):
    root = directory()
    source = root / f"private/{name}-hierarchy.json"
    try:
        with source.open("wb") as output, (root / f"private/{name}-hierarchy.log").open("wb") as log:
            completed = subprocess.run([tool, "--device", device["id"], "hierarchy", "--no-reinstall-driver", "--no-ansi"],
                                       cwd=REPO, env=environment, check=False, timeout=60, stdout=output, stderr=log)
        if completed.returncode != 0:
            print(f"Failure hierarchy unavailable (exit-status={completed.returncode}): {name}", flush=True)
            return
        tree = json.loads(source.read_text())
        if not isinstance(tree, dict):
            print(f"Failure hierarchy unavailable (invalid-shape): {name}", flush=True)
            return
        target = root / "artifacts/hierarchy"
        target.mkdir(exist_ok=True)
        (target / f"{name}.json").write_text(json.dumps(sanitized_hierarchy(tree, fixture), indent=2))
        return True
    except subprocess.TimeoutExpired:
        print(f"Failure hierarchy unavailable (timeout): {name}", flush=True)
    except ValueError:
        print(f"Failure hierarchy unavailable (invalid-json): {name}", flush=True)
    except OSError:
        print(f"Failure hierarchy unavailable (os-error): {name}", flush=True)


def publish(results, summary=False):
    root = directory()
    artifacts = root / "artifacts"
    cases = ET.Element("testsuite", name="Native user journeys", tests=str(len(results)), failures=str(sum(not result["passed"] for result in results)))
    for result in results:
        case = ET.SubElement(cases, "testcase", classname=result["app"], name=result["name"], time=str(result["seconds"]))
        if not result["passed"]:
            ET.SubElement(case, "failure", message=f"Journey failed ({result.get('reason', 'maestro-failure')}); inspect screenshots and hierarchy")
    ET.ElementTree(cases).write(artifacts / "junit.xml", encoding="utf-8", xml_declaration=True)
    (artifacts / "results.json").write_text(json.dumps({"results": results}, indent=2))
    raw = root / "private/maestro"
    if raw.exists() and not raw.is_symlink() and raw.resolve().is_relative_to((root / "private").resolve()):
        for source in raw.rglob("*.png"):
            if source.is_symlink() or not source.is_file() or not source.resolve().is_relative_to(raw.resolve()):
                continue
            target = artifacts / "screenshots" / source.relative_to(raw)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
    table = "| App | Journey | Result |\n| --- | --- | --- |\n" + "\n".join(f"| {result['app']} | {result['name']} | {'PASS' if result['passed'] else 'FAIL'} |" for result in results)
    (artifacts / "summary.md").write_text(table + "\n")
    if summary and os.environ.get("GITHUB_STEP_SUMMARY"):
        Path(os.environ["GITHUB_STEP_SUMMARY"]).write_text(table + "\n")


def run_journey(platform, app, flow, results, backend_expected=True):
    root = directory()
    device = json.loads((root / "private/device.json").read_text())
    fixture = json.loads((root / "private/fixture.json").read_text())
    tool = (root / "private/maestro-path").read_text()
    home = "Create new event" if app == "calendar" else "Compose message"
    name = flow.stem
    started = time.monotonic()
    screenshots = root / f"private/maestro/{app}-{name}"
    screenshots.mkdir(parents=True, exist_ok=True)
    command = [tool, "--device", device["id"], "test", "--format", "JUNIT",
               "--output", str(root / f"private/{app}-{name}.xml"),
               "--test-output-dir", str(screenshots),
               "--env", f"APP_ID=onl.solace.{app}.e2e", "--env", f"HOME_LABEL={home}",
               "--env", "SCREENSHOT_DIR=journey",
               "--env", f"AGENDA_DATE_LABEL={agenda_anchor_label(root / 'private/fixture.json')}",
               "--env", f"AGENDA_DATE_KEY={agenda_anchor_date(root / 'private/fixture.json').isoformat()}",
               "--env", f"EMAIL={fixture['email']}", "--env", f"PASSWORD={fixture['password']}", str(flow)]
    for key, variable in (("peerEmail", "PEER_EMAIL"), ("peerPassword", "PEER_PASSWORD")):
        if key in fixture:
            command[-1:-1] = ["--env", f"{variable}={fixture[key]}"]
    if results and platform == "android":
        command.insert(4, "--no-reinstall-driver")
    environment, state = maestro_environment(), None
    if platform == "ios":
        # Each iOS invocation logs into its own state folder, so its progress cannot mix with another Maestro session's log.
        (root / "private/maestro-state").mkdir(exist_ok=True)
        state = Path(tempfile.mkdtemp(prefix=f"{app}-{name}-", dir=root / "private/maestro-state"))
        environment["XDG_STATE_HOME"] = str(state)
        # The progress parser reads Maestro's default record format, which this variable would replace.
        environment.pop("MAESTRO_CLI_LOG_PATTERN_FILE", None)
    print(f"Running {platform}: {app}/{name}", flush=True)
    # The emulator reaches the API only through adb reverse mappings, which vanish when its adb connection restarts.
    preflight, blocked = connectivity.prepare(device["id"], backend_expected) if platform == "android" else (None, None)
    restored = bool(preflight and preflight["reverseRestored"])
    if restored:
        print(f"Restored Android port forwarding before {app}/{name}", flush=True)
    passed, reason, exit_code = False, blocked, None
    # Without the API the journey would only report a sign-in or loading assertion that says nothing about the app.
    if not blocked:
        timeout = 600
        if platform == "ios":
            timeout = 1500 if app == "calendar" and name == "01-authentication" else 1200
        # A failed journey runs once: a replay would start from app and server state it already changed, such as a completed sign-in.
        try:
            with (root / f"private/{app}-{name}.log").open("wb") as log:
                exit_code = run_maestro(command, environment, log, timeout)
            passed = exit_code == 0
            if not passed:
                reason = failure_kind(root / f"private/{app}-{name}.log", root / f"private/{app}-{name}.xml")
        except subprocess.TimeoutExpired:
            reason = "journey-timeout"
    if app == "mail" and name in CONVERSATION_JOURNEYS:
        timings = collect_reader_timings(screenshots)
        target = root / "artifacts/reader-timings"
        target.mkdir(exist_ok=True)
        (target / f"{name}.json").write_text(json.dumps({"openings": timings}, indent=2))
        if passed and not timings:
            passed = False
            reason = "missing-reader-timings"
    if not passed:
        failures = root / "artifacts/failures"
        failures.mkdir(exist_ok=True)
        original_hierarchy = False
        if blocked:
            details = {"reason": reason, "exceptionType": None, "command": None, "step": None, "assertionTarget": None, "exitCode": None,
                       "commandDurationMs": None, "msSincePreviousTap": None, "commandTimeoutMs": None, "driverTimeoutKind": None,
                       "driverTimeoutCall": None, "hierarchySource": None}
        else:
            details = failure_details(root / f"private/{app}-{name}.log", root / f"private/{app}-{name}.xml", screenshots, reason, exit_code)
            original_hierarchy = export_failed_step_hierarchy(screenshots, fixture, f"{app}-{name}", details)
            details["hierarchySource"] = "failed-step" if original_hierarchy else None
        if platform == "android":
            # After a failed journey this only observes: repairing here would hide what the journey ran against.
            details["connectivity"] = preflight if blocked else connectivity.observe(device["id"], backend_expected)
        (failures / f"{app}-{name}.json").write_text(json.dumps(details, indent=2))
        if app == "mail":
            capture_mail_http_failures(platform, device, failures / f"{app}-{name}-http.json")
        if state:
            # Read before any later capture starts another Maestro session in the same environment.
            (root / "artifacts/progress").mkdir(exist_ok=True)
            (root / f"artifacts/progress/{app}-{name}.json").write_text(json.dumps(maestro_progress(state, screenshots), indent=2))
        if not blocked:
            capture_failure_screenshot(platform, device, f"{app}-{name}")
            if not original_hierarchy and capture_failure_hierarchy(tool, device, fixture, f"{app}-{name}", environment):
                details["hierarchySource"] = "post-failure"
                (failures / f"{app}-{name}.json").write_text(json.dumps(details, indent=2))
    status = "PASS" if passed else f"FAIL ({reason})"
    print(f"{status}: {app}/{name}; inspect the journey report and screenshots", flush=True)
    results.append({"app": app, "name": name, "passed": passed, "seconds": round(time.monotonic() - started, 2), "reason": reason,
                    **({"deviceForwardingRestored": True} if restored else {})})
    publish(results)
    return passed


def run_calendar_start(platform):
    results = []
    for index, name in enumerate(CALENDAR_START):
        passed = run_journey(platform, "calendar", REPO / f"e2e/native/calendar/{name}.yaml", results)
        if index == 0 and not passed:
            raise SystemExit("The calendar authentication prerequisite failed")
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with Path(output).open("a") as destination:
            destination.write("ready=true\n")
    if not all(result["passed"] for result in results):
        raise SystemExit("The calendar management journey failed")


def calendar_checkpoint():
    try:
        results = json.loads((directory() / "artifacts/results.json").read_text())["results"]
        valid = [(result["app"], result["name"], type(result["passed"])) for result in results] == [("calendar", name, bool) for name in CALENDAR_START]
    except (OSError, ValueError, LookupError, TypeError):
        valid = False
    if not valid:
        raise SystemExit("The calendar checkpoint is missing, incomplete or invalid")
    if results[0]["passed"] is not True:
        raise SystemExit("The calendar authentication prerequisite failed")
    return results


def run_mail_tail(platform, scenarios, results):
    if not all(result["passed"] for result in results if result["app"] == "mail"):
        raise SystemExit("The mail content prerequisites failed")
    backend = backend_pid()
    if backend is None:
        raise RuntimeError("Refusing to suspend a process outside the disposable backend")
    os.kill(backend, signal.SIGSTOP)
    try:
        offline_passed = run_journey(platform, "mail", scenarios / "mail/offline.yaml", results, backend_expected=False)
    finally:
        os.kill(backend, signal.SIGCONT)
    if not offline_passed:
        raise SystemExit("The mail offline-read prerequisite failed")
    subprocess.run([sys.executable, REPO / "scripts/e2e/services.py", "wait-api"], check=True)
    if not run_journey(platform, "mail", scenarios / "common/online-recovery.yaml", results):
        raise SystemExit("The mail online-recovery prerequisite failed")
    for flow in sorted((scenarios / "mail").glob("*.yaml")):
        if flow.stem in CONVERSATION_JOURNEYS and not run_journey(platform, "mail", flow, results):
            raise SystemExit("The mail conversation prerequisite failed")
    run_journey(platform, "mail", scenarios / "mail/sign-out.yaml", results)


def run_smoke(platform):
    app = os.environ.get("E2E_APP", "")
    if app not in SMOKE:
        raise SystemExit("E2E_APP must be empty, calendar or mail")
    results = []
    for owner, name in SMOKE[app]:
        if not run_journey(platform, owner, REPO / f"e2e/native/{owner}/{name}.yaml", results):
            break
    publish(results)
    if len(results) != len(SMOKE[app]) or not all(result["passed"] for result in results):
        raise SystemExit("Native smoke journeys failed")


def main(platform, diagnostic=False, resume=False):
    apps = (os.environ["E2E_APP"],) if os.environ.get("E2E_APP") else APPS
    if not set(apps) <= set(APPS):
        raise SystemExit("E2E_APP must be calendar or mail")
    results = calendar_checkpoint() if resume else []
    scenarios = REPO / "e2e/native"
    if diagnostic:
        if platform != "ios":
            raise SystemExit("The focused diagnostic supports iOS only")
        for name in CALENDAR_START:
            if not run_journey(platform, "calendar", scenarios / f"calendar/{name}.yaml", results):
                raise SystemExit("The focused iOS diagnostic failed")
        publish(results)
        return
    # Mail unlocks the account Calendar sets up, so a Mail-only run signs in through Calendar first.
    if apps == ("mail",) and not run_journey(platform, "calendar", scenarios / "calendar/01-authentication.yaml", results):
        raise SystemExit("The calendar authentication prerequisite failed")
    for app in apps:
        flows = sorted(path for path in (scenarios / app).glob("*.yaml")
                       if path.name not in ("offline.yaml", "sign-out.yaml") and path.stem not in CONVERSATION_JOURNEYS
                       and not (resume and app == "calendar" and path.stem in CALENDAR_START))
        if not flows:
            raise RuntimeError(f"No {app} user journeys found")
        for index, flow in enumerate(flows):
            passed = run_journey(platform, app, flow, results)
            if index == 0 and not passed:
                raise SystemExit(f"The {app} authentication/content prerequisite failed")
    if "mail" in apps:
        run_mail_tail(platform, scenarios, results)
    publish(results)
    expected = sum(len(list((scenarios / app).glob("*.yaml"))) for app in apps) + ("mail" in apps) + (apps == ("mail",))
    if len(results) != expected or not all(result["passed"] for result in results):
        raise SystemExit("Native end-to-end journeys failed or required scenarios did not run")


if __name__ == "__main__":
    if sys.argv[1] == "collect":
        saved = directory() / "artifacts/results.json"
        results = json.loads(saved.read_text())["results"] if saved.exists() else [
            {"app": "setup", "name": "setup-did-not-complete", "passed": False, "seconds": 0},
        ]
        publish(results, summary=True)
    elif (mode := {(): main, ("--calendar-start",): run_calendar_start, ("--diagnostic",): lambda platform: main(platform, diagnostic=True),
                   ("--continue",): lambda platform: main(platform, resume=True), ("--smoke",): run_smoke}.get(tuple(sys.argv[2:]))) is None:
        raise SystemExit("Unknown journey arguments")
    else:
        mode(sys.argv[1])
