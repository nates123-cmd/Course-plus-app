#!/usr/bin/env python3
"""chat-bridge: run chat-triggered commands on the Beelink.

claude.ai cannot reach this box. The suite-mcp edge function inserts a row into
Supabase `public.box_commands`; this daemon polls it, runs the matching handler
and writes the result back onto the row:

    status: pending -> running -> done | failed
    result: JSON (handler output, or {"error": str})

Safety rules, in order of importance:
  * Only the handlers in HANDLERS exist. There is no generic "run this" path
    and nothing here ever goes through a shell.
  * Only rows owned by a user in CHAT_BRIDGE_OWNERS are run.
  * A row older than MAX_AGE seconds is failed, not run, so a command queued
    while the daemon was down cannot fire hours later (an AC turning on at 3am).
  * Home Assistant calls are limited to the domains and switches in
    HA_ALLOWED / HA_SWITCHES below.

Separate from media-bridge on purpose: that daemon owns acquiring media and a
bad chat command must not be able to take downloads down with it. Pure stdlib.

Runs as a USER systemd unit (no sudo on this box unattended); see
chat-bridge.service next to this file.
"""
import json, os, re, sqlite3, subprocess, threading, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

SB_URL = os.environ["SUPABASE_URL"].rstrip("/")
SB_KEY = os.environ["SUPABASE_SERVICE_KEY"]
# Comma-separated Supabase user ids whose commands are run (the household).
OWNERS = [u.strip() for u in os.environ["CHAT_BRIDGE_OWNERS"].split(",") if u.strip()]
RADARR = (os.environ.get("RADARR_URL", "http://localhost:7878").rstrip("/"), os.environ.get("RADARR_KEY", ""))
POLL = float(os.environ.get("CHAT_BRIDGE_POLL", "2"))
MAX_AGE = int(os.environ.get("CHAT_BRIDGE_MAX_AGE", "90"))

HA_URL = os.environ.get("HA_URL", "http://127.0.0.1:8123")
HA_AUTH_FILE = os.environ.get("HA_AUTH_FILE", os.path.expanduser("~/apps/homeassistant/.ha_auth"))
PODFEED_DB = os.environ.get("PODFEED_DB", os.path.expanduser("~/apps/podfeed/data/podfeed.db"))
PODFEED_CONTAINER = os.environ.get("PODFEED_CONTAINER", "podfeed")


def log(*a):
    print(datetime.now().strftime("%H:%M:%S"), *a, flush=True)


def http(method, url, headers=None, body=None, timeout=30, form=None):
    data = None
    headers = dict(headers or {})
    if form is not None:
        data = urllib.parse.urlencode(form).encode()
    elif body is not None:
        data = json.dumps(body).encode()
        headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as f:
            t = f.read().decode("utf-8", "replace")
            code = f.status
    except urllib.error.HTTPError as e:
        t = e.read().decode("utf-8", "replace")
        code = e.code
    try:
        return code, json.loads(t) if t else None
    except ValueError:
        return code, t


def sb(method, path, body=None, prefer=None):
    h = {"apikey": SB_KEY, "Authorization": f"Bearer {SB_KEY}"}
    if prefer:
        h["Prefer"] = prefer
    return http(method, f"{SB_URL}/rest/v1/{path}", h, body)


class Refused(Exception):
    """A request the bridge will not run. The message goes back to chat as-is."""


# --------------------------------------------------------------------------- #
# Podcasts (podfeed container + its sqlite db)
# --------------------------------------------------------------------------- #
def _pod_db():
    con = sqlite3.connect(f"file:{PODFEED_DB}?mode=ro", uri=True, timeout=10)
    con.row_factory = sqlite3.Row
    return con


def podcast_add(args):
    url = str(args.get("url") or "").strip()
    mode = str(args.get("mode") or "episode").lower()
    if not re.fullmatch(r"https?://\S{4,2000}", url):
        raise Refused("url must be an http(s) link")
    if mode not in ("episode", "show", "season"):
        raise Refused("mode must be episode, show or season")
    # argv list, never a shell: the url cannot become a command or a flag.
    p = subprocess.run(
        ["docker", "exec", PODFEED_CONTAINER, "python", "/app/podfeed.py", "share", url, mode],
        capture_output=True, text=True, timeout=240)
    out = (p.stdout or "").strip() or (p.stderr or "").strip()
    if p.returncode != 0:
        raise RuntimeError(out[-400:] or f"podfeed exited {p.returncode}")
    return {"message": out[-600:]}


def podcast_status(args):
    limit = max(1, min(int(args.get("limit") or 15), 40))
    with _pod_db() as con:
        rows = con.execute(
            "select e.title, s.name as show, e.status, e.ads_seconds, e.error, e.added, e.done "
            "from episodes e join shows s on s.id = e.show_id "
            "where e.status != 'skipped' order by coalesce(e.done, e.added) desc limit ?", (limit,)).fetchall()
    iso = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds") if t else None
    return {"episodes": [{
        "title": r["title"], "show": r["show"], "status": r["status"],
        "ads_removed_sec": round(r["ads_seconds"]) if r["ads_seconds"] else None,
        "error": r["error"], "added": iso(r["added"]), "finished": iso(r["done"]),
    } for r in rows]}


def podcast_shows(args):
    with _pod_db() as con:
        rows = con.execute("select name, follow, keep from shows order by follow desc, name").fetchall()
    return {"shows": [{"name": r["name"], "following": bool(r["follow"]), "keep_latest": r["keep"]} for r in rows]}


def podcast_unfollow(args):
    want = str(args.get("show") or "").strip()
    if not want:
        raise Refused("show is required")
    con = sqlite3.connect(PODFEED_DB, timeout=15)
    try:
        names = [r[0] for r in con.execute("select name from shows where follow = 1")]
        match = [n for n in names if n.lower() == want.lower()]
        if len(match) != 1:
            raise Refused(f"no followed show named {want!r}. Following: {', '.join(names) or 'none'}")
        # Files are kept; this only stops new episodes (same SQL the /podcast skill uses).
        con.execute("update shows set follow = 0, season = null where name = ?", (match[0],))
        con.commit()
    finally:
        con.close()
    return {"message": f"Unfollowed {match[0]}. Existing episodes are kept."}


# --------------------------------------------------------------------------- #
# Home Assistant
# --------------------------------------------------------------------------- #
# Whole domains chat may drive. Switches are NOT a whole domain: most switch.*
# entities are device config (AC self-clean, child locks, LEDs), so only the
# real loads listed in HA_SWITCHES are reachable.
HA_ALLOWED = ("light", "climate", "cover", "scene")
HA_SWITCHES = {
    "switch.sunset_light", "switch.outdoor_lights", "switch.hallway_light",
    "switch.christmas_tree", "switch.bedroom_table_light", "switch.mattress_cooler",
}
_ha_tok = {"v": None, "exp": 0.0}
_ha_lock = threading.Lock()


def _ha_allowed(eid):
    if not re.fullmatch(r"[a-z_]+\.[a-z0-9_]+", eid or ""):
        return False
    dom = eid.split(".", 1)[0]
    return dom in HA_ALLOWED or eid in HA_SWITCHES or eid.startswith("script.clean_") or dom == "vacuum"


def _ha_token():
    with _ha_lock:
        if _ha_tok["v"] and time.time() < _ha_tok["exp"]:
            return _ha_tok["v"]
        cfg = {}
        for line in open(HA_AUTH_FILE):
            line = line.strip()
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                cfg[k.replace("export ", "").strip()] = v.strip().strip("\"'")
        code, r = http("POST", f"{HA_URL}/auth/token", form={
            "grant_type": "refresh_token", "refresh_token": cfg["REFRESH_TOKEN"], "client_id": cfg["CLIENT_ID"]})
        if code != 200 or not isinstance(r, dict) or not r.get("access_token"):
            raise RuntimeError(f"home assistant auth failed ({code})")
        _ha_tok["v"] = r["access_token"]
        _ha_tok["exp"] = time.time() + min(int(r.get("expires_in") or 1800), 1800) - 120
        return _ha_tok["v"]


def _ha(method, path, body=None):
    code, r = http(method, f"{HA_URL}{path}", {"Authorization": f"Bearer {_ha_token()}"}, body, timeout=20)
    if code not in (200, 201):
        raise RuntimeError(f"home assistant {path} -> {code}: {str(r)[:200]}")
    return r


def _ha_shape(s):
    a = s.get("attributes") or {}
    out = {"entity_id": s["entity_id"], "name": a.get("friendly_name"), "state": s.get("state")}
    dom = s["entity_id"].split(".", 1)[0]
    if dom == "light" and a.get("brightness") is not None:
        out["brightness_pct"] = round(a["brightness"] / 255 * 100)
    if dom == "climate":
        out.update({"current_temp": a.get("current_temperature"), "target_temp": a.get("temperature"),
                    "modes": a.get("hvac_modes")})
    if dom == "cover":
        out["position"] = a.get("current_position")
    return out


def home_state(args):
    q = str(args.get("q") or "").lower().strip()
    kind = str(args.get("kind") or "").lower().strip()
    out = []
    for s in _ha("GET", "/api/states"):
        eid = s["entity_id"]
        if not _ha_allowed(eid):
            continue
        dom = eid.split(".", 1)[0]
        if kind and dom != kind:
            continue
        # Scenes and scripts are only listed when asked for: there are ~50 and
        # they drown out the handful of real devices.
        if dom in ("scene", "script") and not (kind or q):
            continue
        name = str((s.get("attributes") or {}).get("friendly_name") or "")
        if q and q not in eid.lower() and q not in name.lower():
            continue
        out.append(_ha_shape(s))
    return {"entities": out}


def home_set(args):
    eid = str(args.get("entity_id") or "").strip().lower()
    action = str(args.get("action") or "").strip().lower()
    if not _ha_allowed(eid):
        raise Refused(f"{eid or 'that entity'} is not controllable from chat")
    dom = eid.split(".", 1)[0]
    data = {"entity_id": eid}

    def num(key, lo, hi):
        v = args.get(key)
        if v is None or v == "":
            return None
        v = float(v)
        if not lo <= v <= hi:
            raise Refused(f"{key} must be between {lo} and {hi}")
        return v

    if dom in ("light", "switch"):
        if action not in ("on", "off", "toggle"):
            raise Refused("action must be on, off or toggle")
        svc = f"{dom}/turn_{action}" if action != "toggle" else f"{dom}/toggle"
        b = num("brightness_pct", 1, 100)
        if dom == "light" and action == "on" and b is not None:
            data["brightness_pct"] = b
    elif dom == "climate":
        mode = str(args.get("mode") or "").lower().strip()
        temp = num("temperature", 58, 92)
        if action == "off":
            svc, data["hvac_mode"] = "climate/set_hvac_mode", "off"
        elif action in ("on", "set"):
            if mode:
                if mode not in ("auto", "cool", "heat", "heat_cool", "dry", "fan_only", "off"):
                    raise Refused("unknown mode")
                _ha("POST", "/api/services/climate/set_hvac_mode", {"entity_id": eid, "hvac_mode": mode})
            elif action == "on":
                _ha("POST", "/api/services/climate/turn_on", {"entity_id": eid})
            if temp is None:
                return {"message": f"{eid}: {'mode ' + mode if mode else 'on'}", "state": _state(eid)}
            svc, data["temperature"] = "climate/set_temperature", temp
        else:
            raise Refused("action must be on, off or set")
    elif dom == "cover":
        pos = num("position", 0, 100)
        if action == "set" and pos is not None:
            svc, data["position"] = "cover/set_cover_position", pos
        elif action in ("open", "close", "stop"):
            svc = f"cover/{action}_cover"
        else:
            raise Refused("action must be open, close, stop, or set with position")
    elif dom in ("scene", "script"):
        if action not in ("on", "activate"):
            raise Refused("action must be activate")
        svc = f"{dom}/turn_on"
    elif dom == "vacuum":
        if action not in ("dock", "stop"):
            raise Refused("action must be dock or stop (start a room with a script.clean_* entity)")
        svc = "vacuum/return_to_base" if action == "dock" else "vacuum/stop"
    else:
        raise Refused("not controllable from chat")

    _ha("POST", f"/api/services/{svc}", data)
    time.sleep(1.0)  # let the device report back before reading the new state
    return {"message": f"{eid}: {svc.split('/', 1)[1]}", "state": _state(eid)}


def _state(eid):
    try:
        return _ha_shape(_ha("GET", f"/api/states/{eid}"))
    except Exception:
        return None


# --------------------------------------------------------------------------- #
# Media: cancel a movie download
# --------------------------------------------------------------------------- #
def _radarr(method, path, body=None):
    return http(method, f"{RADARR[0]}/api/v3/{path}", {"X-Api-Key": RADARR[1]}, body, timeout=30)


def media_cancel(args, user):
    """Stop one of the caller's own movie downloads. media-bridge treats "unmonitored with no file" as
    cancelled and flips the row itself, so this only has to tell Radarr."""
    rid = str(args.get("request_id") or "")
    if not re.fullmatch(r"[0-9a-f-]{36}", rid):
        raise Refused("request_id must be a media request id")
    code, rows = sb("GET", f"media_requests?id=eq.{rid}&user_id=eq.{user}&select=id,title,media_type,status,detail")
    if code != 200 or not rows:
        raise Refused("no such download request")
    r = rows[0]
    if r["media_type"] != "movie":
        raise Refused("only movie downloads can be cancelled from chat")
    if r["status"] in ("downloaded", "failed", "cancelled"):
        raise Refused(f"{r['title']} is already {r['status']}")
    if r["status"] == "pending":
        sb("PATCH", f"media_requests?id=eq.{rid}&status=eq.pending", {"status": "cancelled"}, prefer="return=minimal")
        return {"message": f"Cancelled {r['title']} before it started."}
    try:
        arr_id = (json.loads(r.get("detail") or "{}") or {}).get("arr_id")
    except ValueError:
        arr_id = None
    if not isinstance(arr_id, int):
        raise RuntimeError("the request has no Radarr id yet; try again in a minute")
    code, movie = _radarr("GET", f"movie/{arr_id}")
    if code != 200 or not isinstance(movie, dict):
        raise RuntimeError(f"radarr movie lookup {code}")
    if movie.get("hasFile"):
        raise Refused(f"{r['title']} has already finished downloading")
    movie["monitored"] = False
    code, resp = _radarr("PUT", f"movie/{arr_id}", movie)
    if code not in (200, 202):
        raise RuntimeError(f"radarr unmonitor {code}: {str(resp)[:160]}")
    removed = 0
    code, q = _radarr("GET", f"queue/details?movieId={arr_id}")
    for item in q if code == 200 and isinstance(q, list) else []:
        # Via the queue API, never straight from qBittorrent: that leaves a
        # phantom queue row which blocks every later grab of the title.
        c, _ = _radarr("DELETE", f"queue/{item['id']}?removeFromClient=true&blocklist=false")
        removed += c in (200, 204)
    return {"message": f"Stopped {r['title']}: unmonitored in Radarr, {removed} download(s) removed. "
                       f"Cue shows it as Stopped within about 10 minutes."}


# --------------------------------------------------------------------------- #
# Notes + memory (Nate only)
# --------------------------------------------------------------------------- #
# Three plain-markdown folders on this box:
#   memory  ~/.claude/projects/-home-nate/memory  Claude Code memory (Syncthing <-> Mac)
#   vault   ~/vault                               Obsidian vault (Syncthing <-> Mac <-> iCloud <-> phone)
#   apple   ~/notes-mirror                        Apple Notes, read-only nightly export from the Mac
# Reads never leave these roots (realpath check). The only write is note_save,
# into the vault, and it never overwrites: create refuses an existing file,
# append adds a dated section to the end.
NATE = os.environ.get("CHAT_BRIDGE_NATE") or (OWNERS[0] if OWNERS else "")
ROOTS = {
    "memory": os.path.expanduser(os.environ.get("MEMORY_DIR", "~/.claude/projects/-home-nate/memory")),
    "vault": os.path.expanduser(os.environ.get("VAULT_DIR", "~/vault")),
    "apple": os.path.expanduser(os.environ.get("APPLE_NOTES_DIR", "~/notes-mirror")),
}
PRIVATE = {"memory_search", "memory_read", "note_search", "note_read", "note_save"}
_SKIP_DIRS = {".obsidian", ".stversions", ".stfolder", ".trash", ".git"}
_BAD_NAME = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


def _md_files(root):
    if not os.path.isdir(root):
        return
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in _SKIP_DIRS and not d.startswith(".")]
        for fn in filenames:
            if fn == "INDEX.md" and dirpath == root:
                continue  # the Apple Notes mirror's table of contents matches everything
            if fn.endswith(".md") and ".sync-conflict-" not in fn and not fn.startswith("."):
                yield os.path.join(dirpath, fn)


def _read_text(path, cap=400_000):
    with open(path, encoding="utf-8", errors="replace") as f:
        return f.read(cap)


def _front(text):
    """name/description from a memory file's frontmatter, if it has one."""
    out = {}
    if text.startswith("---"):
        end = text.find("\n---", 3)
        for line in text[3:end if end > 0 else 0].splitlines():
            if ":" in line and not line.startswith(" "):
                k, v = line.split(":", 1)
                out[k.strip()] = v.strip().strip("\"'")
    return out


def _words(q):
    w = [x for x in re.findall(r"[\w'’-]+", str(q or "").lower()) if len(x) > 1]
    if not w:
        raise Refused("q needs at least one word to search for")
    return w[:12]


def _search(sources, q, limit):
    words = _words(q)
    limit = max(1, min(int(limit or 8), 25))
    hits = []
    for src in sources:
        root = ROOTS[src]
        for path in _md_files(root):
            try:
                text = _read_text(path)
            except OSError:
                continue
            rel = os.path.relpath(path, root)
            low, name = text.lower(), rel.lower()
            present = [w for w in words if w in low or w in name]
            if not present:
                continue
            score = sum(low.count(w) + 8 * name.count(w) for w in present) + 25 * len(present)
            fm = _front(text) if src == "memory" else {}
            body = text
            if text.startswith("---"):
                end = text.find("\n---", 3)
                body = text[end + 4:] if end > 0 else text
            snippets = []
            for line in body.splitlines():
                ll = line.lower()
                if any(w in ll for w in words) and line.strip() and not line.startswith("---"):
                    snippets.append(line.strip()[:220])
                    if len(snippets) == 3:
                        break
            hits.append({
                "all_words": len(present) == len(words), "score": score,
                "path": f"{src}/{rel}", "title": fm.get("name") or os.path.splitext(os.path.basename(rel))[0],
                **({"description": fm["description"][:300]} if fm.get("description") else {}),
                "modified": datetime.fromtimestamp(os.path.getmtime(path), timezone.utc).date().isoformat(),
                "snippets": snippets,
            })
    # Notes that contain every word first, then by score.
    hits.sort(key=lambda h: (not h["all_words"], -h["score"]))
    for h in hits:
        h.pop("score")
    return {"results": hits[:limit], "total_matches": len(hits)}


def _resolve(path, allowed):
    """'vault/Claude/x.md' -> absolute path, refusing anything outside its root."""
    src, _, rel = str(path or "").strip().lstrip("/").partition("/")
    if src not in allowed or not rel:
        raise Refused(f"path must start with one of: {', '.join(s + '/' for s in allowed)}")
    if not rel.endswith(".md"):
        rel += ".md"
    root = os.path.realpath(ROOTS[src])
    full = os.path.realpath(os.path.join(root, rel))
    if not full.startswith(root + os.sep):
        raise Refused("path is outside the notes folders")
    return src, full


def _read(src, full, cap=30_000):
    if not os.path.isfile(full):
        raise Refused("no such note. Search first and pass the path exactly as returned")
    text = _read_text(full, cap + 1)
    return {"path": f"{src}/{os.path.relpath(full, os.path.realpath(ROOTS[src]))}",
            "modified": datetime.fromtimestamp(os.path.getmtime(full), timezone.utc).isoformat(timespec="minutes"),
            "truncated": len(text) > cap, "content": text[:cap]}


def memory_search(args):
    return _search(["memory"], args.get("q"), args.get("limit"))


def memory_read(args):
    name = str(args.get("name") or "").strip()
    if name.startswith("memory/"):
        name = name[len("memory/"):]
    if not name or "/" in name:
        raise Refused("name is a memory file name from memory_search, e.g. project_stoop_light.md")
    return _read(*_resolve("memory/" + name, ("memory",)))


def note_search(args):
    src = str(args.get("source") or "all").lower()
    sources = {"all": ["vault", "apple"], "obsidian": ["vault"], "vault": ["vault"], "apple": ["apple"]}.get(src)
    if not sources:
        raise Refused("source must be all, obsidian or apple")
    return _search(sources, args.get("q"), args.get("limit"))


def note_read(args):
    return _read(*_resolve(args.get("path"), ("vault", "apple")))


def _clean_segment(s, max_len):
    s = _BAD_NAME.sub("-", str(s or "")).strip().strip(".").strip()
    return re.sub(r"\s+", " ", s)[:max_len].strip()


def note_save(args):
    title = _clean_segment(args.get("title"), 100)
    body = str(args.get("body") or "").strip()
    mode = str(args.get("mode") or "create").lower()
    if not title:
        raise Refused("title is required")
    if not body:
        raise Refused("body is required")
    if len(body) > 60_000:
        raise Refused("body is too long for one note (60k characters max)")
    if mode not in ("create", "append"):
        raise Refused("mode must be create or append")
    folder = "/".join(p for p in (_clean_segment(x, 60) for x in str(args.get("folder") or "Claude").split("/")) if p) or "Claude"
    vault = os.path.realpath(ROOTS["vault"])
    if not os.path.isdir(vault):
        raise RuntimeError("the Obsidian vault is not on the home server yet")
    d = os.path.realpath(os.path.join(vault, folder))
    if not (d == vault or d.startswith(vault + os.sep)):
        raise Refused("folder is outside the vault")
    full = os.path.join(d, title + ".md")
    rel = os.path.relpath(full, vault)
    now = datetime.now(timezone.utc).astimezone()
    try:
        from zoneinfo import ZoneInfo
        now = datetime.now(ZoneInfo("America/New_York"))
    except Exception:
        pass
    stamp = now.strftime("%Y-%m-%d %-I:%M %p")
    if os.path.exists(full):
        if mode != "append":
            raise Refused(f"a note named {rel!r} already exists. Use mode append to add to it, or another title")
        with open(full, "a", encoding="utf-8") as f:
            f.write(f"\n\n## {stamp}\n\n{body}\n")
        return {"message": f"Appended to Obsidian note {rel}", "path": f"vault/{rel}"}
    os.makedirs(d, exist_ok=True)
    tmp = full + ".tmp-chat-bridge"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(f"---\ncreated: {now.strftime('%Y-%m-%d %H:%M')}\nsource: claude\n---\n\n{body}\n")
    os.replace(tmp, full)
    return {"message": f"Saved Obsidian note {rel}", "path": f"vault/{rel}"}


HANDLERS = {
    "memory_search": memory_search,
    "memory_read": memory_read,
    "note_search": note_search,
    "note_read": note_read,
    "note_save": note_save,
    "podcast_add": podcast_add,
    "podcast_status": podcast_status,
    "podcast_shows": podcast_shows,
    "podcast_unfollow": podcast_unfollow,
    "home_state": home_state,
    "home_set": home_set,
    "media_cancel": media_cancel,
}


# --------------------------------------------------------------------------- #
# Loop
# --------------------------------------------------------------------------- #
def _finish(row_id, status, result):
    sb("PATCH", f"box_commands?id=eq.{row_id}",
       {"status": status, "result": result, "finished_at": datetime.now(timezone.utc).isoformat()},
       prefer="return=minimal")


def run(row):
    kind, args = row["kind"], row.get("args") or {}
    try:
        fn = HANDLERS.get(kind)
        if not fn:
            raise Refused(f"unknown command {kind!r}")
        if not isinstance(args, dict):
            raise Refused("args must be an object")
        # Memory and notes are Nate's alone, whoever else the household lets in.
        if kind in PRIVATE and (not NATE or row["user_id"] != NATE):
            raise Refused("notes and memory are only available to Nate")
        # media_cancel acts on the caller's own request, so it needs to know who asked.
        result = fn(args, row["user_id"]) if kind == "media_cancel" else fn(args)
        _finish(row["id"], "done", result)
        log(f"{kind} done")
    except Refused as e:
        _finish(row["id"], "failed", {"error": str(e)})
        log(f"{kind} refused: {e}")
    except Exception as e:
        _finish(row["id"], "failed", {"error": str(e)[:300]})
        log(f"{kind} failed: {e!r}")


def tick(pool):
    code, rows = sb("GET", f"box_commands?status=eq.pending&user_id=in.({','.join(OWNERS)})&order=created_at.asc&limit=10")
    if code != 200 or not isinstance(rows, list):
        raise RuntimeError(f"poll {code}: {str(rows)[:160]}")
    now = datetime.now(timezone.utc)
    for row in rows:
        age = (now - datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))).total_seconds()
        if age > MAX_AGE:
            _finish(row["id"], "failed", {"error": f"expired: waited {int(age)}s for the home server"})
            log(f"{row['kind']} expired after {int(age)}s")
            continue
        # Claim it. The status filter makes this a compare-and-set, so a row is
        # never run twice even if two ticks overlap.
        code, claimed = sb("PATCH", f"box_commands?id=eq.{row['id']}&status=eq.pending",
                           {"status": "running"}, prefer="return=representation")
        if code == 200 and claimed:
            pool.submit(run, row)


if __name__ == "__main__":
    log(f"chat-bridge up: {len(OWNERS)} user(s), poll {POLL}s, max age {MAX_AGE}s, handlers {', '.join(HANDLERS)}")
    pool = ThreadPoolExecutor(max_workers=4)
    fails = 0
    while True:
        try:
            tick(pool)
            fails = 0
        except Exception as e:
            fails += 1
            if fails in (1, 10) or fails % 100 == 0:
                log("tick error", repr(e))
        time.sleep(POLL if fails < 5 else 15)
