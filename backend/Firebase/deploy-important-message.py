#!/usr/bin/env python3
"""Publishes the app's important message box to Remote Config.

    ./deploy-important-message.py               (asks which project)
    ./deploy-important-message.py staging       (or prod, or a project id)
    ./deploy-important-message.py prod --dry-run

Asks for each field in turn. Each question offers the value live in that
project now: Enter keeps it, `-` clears a text field, and `\\n` in the text
starts a new line.

It changes only the important_* keys of the project's live template, so
nothing else in Remote Config is touched. The template is downloaded at the
start and published at the end.

important_message_id is set by the script. A new id means everyone sees the
message, including people who closed the last one with OK. The script makes a
new id whenever the title, body or link changes. With the text unchanged it
asks whether to show the message again.

Publishing to prod also writes the same values into remote_config_tim.json.
Without that, the next deploy-remote-config.sh would put back whatever the
file last held.

The message goes to every user of both apps, in every language. To limit it
(one app, one platform, older versions only), add a condition to these keys in
the Firebase console.
"""

import datetime
import json
import os
import subprocess
import sys
import tempfile

try:
    import readline  # noqa: F401 (arrow keys and line editing in input())
except ImportError:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
FUNCTIONS = os.path.join(HERE, "functions")
REPO_TEMPLATE = os.path.join(HERE, "remote_config_tim.json")
FIREBASE = ["npx", "--prefix", FUNCTIONS, "firebase"]

PROJECTS = {"staging": "teacher-in-a-moment-staging", "prod": "teacher-in-a-moment"}
PROD_PROJECT = PROJECTS["prod"]

SHOW = "important_show_box_message"
TITLE = "important_message_title"
BODY = "important_message_body"
URL = "important_message_url"
ID = "important_message_id"
KEYS = [SHOW, TITLE, BODY, URL, ID]


# ─── Terminal ────────────────────────────────────────────────────────────────

def shown(text):
    return text.replace("\n", "\\n")


def ask_text(label, current):
    hint = f" [{shown(current)}]" if current else ""
    answer = input(f"{label}{hint}: ").strip()
    if not answer:
        return current
    if answer == "-":
        return ""
    return answer.replace("\\n", "\n")


def ask_yes_no(label, default):
    hint = "Y/n" if default else "y/N"
    while True:
        answer = input(f"{label} [{hint}]: ").strip().lower()
        if not answer:
            return default
        if answer in ("y", "yes"):
            return True
        if answer in ("n", "no"):
            return False
        print("  Answer y or n.")


def ask_url(current):
    while True:
        url = ask_text("Link the Update button opens (store page or site)", current)
        if url.startswith(("https://", "http://")):
            return url
        print("  A forced message needs a full link, starting with https://")


# ─── Template ────────────────────────────────────────────────────────────────

def run(args, cwd=None):
    result = subprocess.run(args, cwd=cwd)
    if result.returncode != 0:
        sys.exit(f"failed: {' '.join(args)}")


def all_parameters(template):
    """Every parameter, top-level or inside a parameter group, by key."""
    found = dict(template.get("parameters", {}))
    for group in template.get("parameterGroups", {}).values():
        found.update(group.get("parameters", {}))
    return found


def value_of(parameters, key):
    return parameters.get(key, {}).get("defaultValue", {}).get("value", "")


def set_value(template, key, value, definitions):
    """Sets the default value where the key already lives, or adds the key."""
    for group in template.get("parameterGroups", {}).values():
        if key in group.get("parameters", {}):
            group["parameters"][key]["defaultValue"] = {"value": value}
            return
    parameters = template.setdefault("parameters", {})
    if key not in parameters:
        parameters[key] = dict(definitions.get(key, {}))
    parameters[key]["defaultValue"] = {"value": value}


def new_id():
    return "msg-" + datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")


# ─── Main ────────────────────────────────────────────────────────────────────

def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    dry_run = "--dry-run" in sys.argv[1:]

    name = args[0] if args else input("Project, staging or prod [staging]: ").strip() or "staging"
    project = PROJECTS.get(name, name)
    is_prod = project == PROD_PROJECT
    print(f"\nProject: {project}{'  ← PRODUCTION' if is_prod else ''}")

    repo_template = json.load(open(REPO_TEMPLATE, encoding="utf-8"))
    definitions = {k: v for k, v in repo_template["parameters"].items() if k in KEYS}

    work = tempfile.mkdtemp(prefix="important-message-")
    live_path = os.path.join(work, "remote_config.json")
    print("Downloading the live template…")
    run(FIREBASE + ["remoteconfig:get", "--project", project, "-o", live_path])
    template = json.load(open(live_path, encoding="utf-8"))
    live = all_parameters(template)

    current = {key: value_of(live, key) for key in KEYS}
    was_on = current[SHOW] == "true"
    print(f"\nLive now: box {'ON' if was_on else 'off'}, id {current[ID] or '(none)'}\n")

    show = ask_yes_no("Show the message box", was_on)
    new = dict(current, **{SHOW: "true" if show else "false"})

    if show:
        while True:
            new[TITLE] = ask_text("Title", current[TITLE])
            new[BODY] = ask_text("Body", current[BODY])
            if new[TITLE] or new[BODY]:
                break
            print("  The app shows nothing when title and body are both empty.")

        dismissable = ask_yes_no("Can users close it with OK", not current[URL])
        if dismissable:
            new[URL] = ""
        else:
            print("  Forced: the button opens the link, and the box never closes until you")
            print("  turn it off here. Without a condition in the console it locks out")
            print("  every user of both apps, including the ones who already updated.")
            new[URL] = ask_url(current[URL])

        changed = any(new[k] != current[k] for k in (TITLE, BODY, URL))
        if changed or not current[ID]:
            new[ID] = new_id()
        elif ask_yes_no(f"Same message as live (id {current[ID]}). Show it again to users who closed it", False):
            new[ID] = new_id()

    print("\n─── To publish " + "─" * 40)
    for key in KEYS:
        mark = "  (changed)" if new[key] != current[key] else ""
        print(f"  {key:28} {shown(new[key]) or '(empty)'}{mark}")
    overrides = sorted({
        c["name"] if isinstance(c, dict) else c
        for key in KEYS
        for c in live.get(key, {}).get("conditionalValues", {})
    })
    if overrides:
        print(f"\n  Note: conditions {', '.join(overrides)} set their own values on these keys;")
        print("  users they match keep those values. Change them in the Firebase console.")
    print()

    if new == current:
        print("Nothing changed; nothing published.")
        return

    for key in KEYS:
        set_value(template, key, new[key], definitions)
    json.dump(template, open(live_path, "w", encoding="utf-8"), indent=2, ensure_ascii=False)

    if dry_run:
        print(f"Dry run: the template that would be published is {live_path}")
        return

    if not ask_yes_no(f"Publish to {project}", False):
        print("Not published.")
        return

    json.dump({"remoteconfig": {"template": "remote_config.json"}},
              open(os.path.join(work, "firebase.json"), "w"))
    # Run from the work folder: the CLI resolves the template against the
    # working directory, not the config file's.
    run(FIREBASE + ["deploy", "--config", "firebase.json", "--project", project,
                    "--only", "remoteconfig", "--non-interactive"], cwd=work)

    if is_prod:
        for key in KEYS:
            set_value(repo_template, key, new[key], definitions)
        with open(REPO_TEMPLATE, "w", encoding="utf-8") as f:
            json.dump(repo_template, f, indent=2, ensure_ascii=False)
            f.write("\n")
        print("Also wrote the values into remote_config_tim.json; commit it.")

    print("\nPublished. Apps pick it up on their next fetch, within the hour.")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        print("\nStopped; nothing published.")
        sys.exit(130)
