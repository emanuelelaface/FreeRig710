"""Audio WebSocket hand-over between browser tabs (firmware side).

Regression test for the reboot that happened when one tab gave up the radio
audio and another one connected within about 100 ms (main page audio on, then
RTTY and a band). The new connection usually gets the socket number the old
one just released; the sender task of the old connection, still inside its
last 100 ms PCM read, took the new connection for its own and kept reading.
With the sender of the new connection that made two tasks blocked on one
FreeRTOS stream buffer, which fails configASSERT() in xStreamBufferReceive().

The test cuts the functions involved out of the real firmware sources, builds
them into tests/audio_ws_handover_sim.c (a deterministic model of the FreeRTOS
and esp_http_server pieces they use) and replays hand-overs with every timing
from "new tab connects first" to "new tab connects 160 ms later", under random
task schedules. It needs a C compiler ("cc") and POSIX threads.

Run with a different source tree as argument to see how that tree behaves:
    python3 tests/test_audio_ws_handover.py /path/to/other/FreeRig710
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import re
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


def function_text(source: str, signature: str, required: bool = True) -> str:
    """Returns the definition that starts with `signature` (a regex), braces matched."""
    match = re.search(signature, source, re.M)
    if not match:
        if required:
            raise AssertionError(f"not found in the firmware source: {signature}")
        return ""
    i = source.index("{", match.end() - 1)
    depth = 0
    while True:
        ch = source[i]
        if ch == '"' or ch == "'":
            quote = ch
            i += 1
            while source[i] != quote:
                i += 2 if source[i] == "\\" else 1
        elif source.startswith("//", i):
            i = source.index("\n", i)
        elif source.startswith("/*", i):
            i = source.index("*/", i) + 1
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return source[match.start():i + 1] + "\n"
        i += 1


def extract(root: Path) -> tuple[str, list[str]]:
    api = (root / "components/web_api/control_api.c").read_text()
    audio = (root / "components/ft710_audio/ft710_audio.c").read_text()
    defines = []
    chunks = []

    for name in ("AUDIO_WS_RX_CHUNK", "AUDIO_WS_TASK_STACK", "AUDIO_WS_TASK_PRIO"):
        chunks.append(re.search(rf"^#define {name} .*$", api, re.M).group(0) + "\n")

    # The audio WebSocket state: everything from the server handle to the TX source.
    first = api.index("static httpd_handle_t s_server;")
    last_line = "static audio_tx_source_t s_audio_tx_source = AUDIO_TX_SOURCE_NONE;"
    state = api[first:api.index(last_line) + len(last_line)] + "\n"
    chunks.append(state)

    chunks.append(function_text(api, r"^static bool audio_ws_is_active\s*\("))
    chunks.append(function_text(api, r"^static bool audio_ws_session_is_current\s*\(", required=False))
    chunks.append(function_text(api, r"^static void audio_ws_close_session\s*\(", required=False))
    chunks.append(function_text(api, r"^static void audio_ws_close\s*\("))
    arguments = re.search(r"^typedef struct \{[^}]*\} audio_ws_sender_args_t;\n", api, re.M)
    chunks.append(arguments.group(0) if arguments else "")
    chunks.append(function_text(api, r"^static void audio_ws_sender\s*\("))
    chunks.append(function_text(api, r"^static esp_err_t audio_ws_post_handshake\s*\("))

    chunks.append(function_text(api, r"^static esp_err_t audio_ws_end_of_connection\s*\(", required=False))
    # The frame handler is long; what matters here is its first step, which
    # decides what a CLOSE frame or a dead socket does to the connection. Take
    # the text up to the first check of a data frame and close the function.
    handler = function_text(api, r"^static esp_err_t audio_ws_handler\s*\(")
    first_data_check = "    if (frame.len > 16384) {"
    assert first_data_check in handler, "audio_ws_handler() changed: update where the simulation cuts it"
    handler_head = (handler[:handler.index(first_data_check)].replace("audio_ws_handler(", "audio_ws_handler_head(", 1)
                    + "    (void)fd;\n    return ESP_OK;\n}\n")
    if "s_audio_ws_reader_mutex" in state:
        register = function_text(api, r"^esp_err_t control_api_register\s*\(")
        assert "s_audio_ws_reader_mutex = xSemaphoreCreateMutex();" in register, \
            "control_api_register() must create the PCM reader mutex before the audio WebSocket is registered"
        assert register.index("s_audio_ws_reader_mutex = xSemaphoreCreateMutex();") < register.index("httpd_register_uri_handler"), \
            "the PCM reader mutex must exist before the first connection can arrive"
        defines.append("-DHAVE_AUDIO_WS_READER_MUTEX")

    # Same order as in the source file, so that a use before its definition
    # fails here like it would in the firmware build.
    chunks = sorted((chunk for chunk in chunks if chunk), key=api.index) + [handler_head]
    parts = ["/* Generated by tests/test_audio_ws_handover.py from the firmware sources. */\n"]
    for name in ("ft710_audio_pcm_stream_open", "ft710_audio_pcm_stream_read", "ft710_audio_pcm_stream_close"):
        parts.append(function_text(audio, rf"^\w[\w \*]*\b{name}\s*\("))
    return "".join(parts + chunks), defines


def build(root: Path, directory: Path) -> Path:
    text, defines = extract(root)
    (directory / "audio_ws_under_test.inc").write_text(text)
    (directory / "esp_err.h").write_text("/* esp_err_t comes from the simulation. */\n")
    executable = directory / "audio_ws_handover_sim"
    subprocess.run([
        "cc", "-std=c11", "-O1", "-Wall", "-Wextra", "-Werror", "-Wno-unused-function", "-Wno-unused-variable",
        "-pthread", *defines,
        "-I", str(directory), "-I", str(root / "components/ft710_audio/include"),
        str(HERE / "audio_ws_handover_sim.c"), "-o", str(executable),
    ], check=True)
    return executable


# (name, simulation arguments, outcomes tolerated besides "ok").
# Delays are the time from "old tab closes" to "new tab connects" in ms;
# negative means the new tab connects first. Every run is reproducible: the
# simulation is a pure function of its arguments.
SWEEPS = [
    ("tab closes, another connects",
     ["--scenario", "1", "--delay-min", "-20", "--delay-max", "160", "--delay-step", "2", "--seeds", "4"], ()),
    ("  ... while a page floods the server with requests",
     ["--scenario", "1", "--delay-min", "-20", "--delay-max", "160", "--delay-step", "2", "--seeds", "4", "--flood", "1"], ()),
    ("  ... PTT release waits on CAT",
     ["--scenario", "1", "--delay-min", "-20", "--delay-max", "160", "--delay-step", "2", "--seeds", "4",
      "--teardown-wait", "500"], ()),
    ("  ... flood and CAT waits",
     ["--scenario", "1", "--delay-min", "-20", "--delay-max", "160", "--delay-step", "2", "--seeds", "4", "--flood", "1",
      "--teardown-wait", "500"], ()),
    ("  ... both at the same moment (-4..+4 ms), flood",
     ["--scenario", "1", "--delay-min", "-4", "--delay-max", "4", "--delay-step", "1", "--seeds", "40", "--flood", "1"], ()),
    ("  ... new connection gets another descriptor, flood",
     ["--scenario", "1", "--delay-min", "-20", "--delay-max", "160", "--delay-step", "4", "--seeds", "4", "--flood", "1",
      "--lower-fd-free", "1"], ()),
    ("tab vanishes without CLOSE, another connects",
     ["--scenario", "4", "--delay-min", "0", "--delay-max", "160", "--delay-step", "2", "--seeds", "4"], ()),
    # The HTTP server drops the audio connection on its own (as its LRU purge
    # does) while audio is flowing. No reboot and the new tab gets its audio,
    # but the last frame the old sender had queued can still land on whatever
    # connection holds the descriptor by then: known, and tolerated here.
    ("server drops the owner, another tab connects",
     ["--scenario", "2", "--delay-min", "0", "--delay-max", "160", "--delay-step", "4", "--seeds", "4"], ("foreign", "garbage")),
    ("six hand-overs in a row, flood and CAT waits",
     ["--scenario", "3", "--seeds", "150", "--flood", "1", "--teardown-wait", "200"], ()),
    ("tab closes or vanishes, nobody takes over",
     ["--scenario", "5", "--seeds", "200", "--flood", "1", "--teardown-wait", "200"], ()),
]


def run_sweeps(executable: Path) -> list[tuple[str, int, dict[str, int], tuple[str, ...]]]:
    def one(sweep):
        name, arguments, tolerated = sweep
        result = subprocess.run([str(executable), *arguments], text=True, capture_output=True)
        line = next((l for l in result.stdout.splitlines() if l.startswith("RESULT ")), "")
        assert line, f"{name}: the simulation printed no result\n{result.stdout}\n{result.stderr}"
        counts = {key: int(value) for key, value in (item.split("=") for item in line.split()[1:])}
        counts.pop("scenario")
        return name, counts.pop("trials"), counts, tolerated

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(one, SWEEPS))


def main() -> None:
    arguments = [a for a in sys.argv[1:] if a != "--report"]
    report = "--report" in sys.argv[1:]
    root = Path(arguments[0]).resolve() if arguments else ROOT
    with tempfile.TemporaryDirectory() as directory:
        results = run_sweeps(build(root, Path(directory)))
    total = sum(trials for _, trials, _, _ in results)
    failures = []
    for name, trials, counts, tolerated in results:
        other = {key: value for key, value in counts.items() if key != "ok" and value}
        if report:
            print(f"{name:<52} {trials:>5} runs: " + ", ".join(f"{value} {key}" for key, value in counts.items() if value))
        bad = {key: value for key, value in other.items() if key not in tolerated}
        if bad or counts.get("ok", 0) + sum(other.values()) != trials:
            failures.append(f"{name.strip(' .')}: {trials} runs, " + ", ".join(f"{value} {key}" for key, value in bad.items()))
    if report:
        return
    if failures:
        print("audio WebSocket hand-over simulation FAILED", file=sys.stderr)
        for failure in failures:
            print("  " + failure, file=sys.stderr)
        print('  ("crash" = two tasks blocked reading the PCM stream buffer: configASSERT, reboot)', file=sys.stderr)
        sys.exit(1)
    print(f"audio WebSocket hand-over simulation ({total} runs, {len(results)} situations): OK")


if __name__ == "__main__":
    main()
