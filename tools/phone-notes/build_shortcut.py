#!/usr/bin/env python3
"""Build and sign the "Save Claude Notes" iPhone Shortcut.

    python3 tools/phone-notes/build_shortcut.py ~/.phone-notes-key out.shortcut

The key is baked into the output file, so never commit or share that file.
Flow: pull waiting notes, and for each one create it in Apple Notes, then ack.
The ack comes last on purpose: a failed create is offered again, not lost.
"""
import os, plistlib, subprocess, sys, tempfile, uuid

URL = "https://xsmnfcmtbpeaccnyinkr.supabase.co/functions/v1/phone-notes"
key = open(os.path.expanduser(sys.argv[1])).read().strip()
out = os.path.abspath(os.path.expanduser(sys.argv[2]))
uid = lambda: str(uuid.uuid4()).upper()


def text(s, *atts):
    """A text field; each U+FFFC in s is replaced by the matching attachment."""
    at = [i for i, c in enumerate(s) if c == "\ufffc"]
    return {"Value": {"string": s, "attachmentsByRange": {f"{{{i}, 1}}": a for i, a in zip(at, atts)}},
            "WFSerializationType": "WFTextTokenString"}


def output(u, name):
    return {"Type": "ActionOutput", "OutputUUID": u, "OutputName": name}


def attach(a):
    return {"Value": a, "WFSerializationType": "WFTextTokenAttachment"}


def action(ident, **params):
    return {"WFWorkflowActionIdentifier": ident, "WFWorkflowActionParameters": params}


def post(url, u):
    return action("is.workflow.actions.downloadurl", UUID=u, WFURL=url, WFHTTPMethod="POST", ShowHeaders=True,
                  WFHTTPHeaders={"Value": {"WFDictionaryFieldValueItems": [
                      {"WFItemType": 0, "WFKey": text("x-notes-key"), "WFValue": text(key)}]},
                      "WFSerializationType": "WFDictionaryFieldValue"},
                  WFHTTPBodyType="Json",
                  WFJSONValues={"Value": {"WFDictionaryFieldValueItems": []}, "WFSerializationType": "WFDictionaryFieldValue"})


pull, notes, md, rich, nid, loop = (uid() for _ in range(6))
item = {"Type": "Variable", "VariableName": "Repeat Item"}
value = lambda k, src, u: action("is.workflow.actions.getvalueforkey", UUID=u, WFDictionaryKey=k, WFInput=attach(src))
EACH = "is.workflow.actions.repeat.each"

workflow = {
    "WFWorkflowMinimumClientVersion": 900, "WFWorkflowMinimumClientVersionString": "900",
    "WFWorkflowClientVersion": "2605.0.5", "WFWorkflowHasShortcutInputVariables": False,
    "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4274264319, "WFWorkflowIconGlyphNumber": 59511},
    "WFWorkflowImportQuestions": [], "WFWorkflowTypes": [], "WFWorkflowInputContentItemClasses": [],
    "WFWorkflowOutputContentItemClasses": [],
    "WFWorkflowActions": [
        post(URL + "?pull=1", pull),
        value("notes", output(pull, "Contents of URL"), notes),
        action(EACH, GroupingIdentifier=loop, WFControlFlowMode=0, WFInput=attach(output(notes, "Dictionary Value"))),
        value("id", item, nid),
        value("markdown", item, md),
        action("is.workflow.actions.getrichtextfrommarkdown", UUID=rich, WFInput=attach(output(md, "Dictionary Value"))),
        action("com.apple.mobilenotes.SharingExtension", UUID=uid(), OpenWhenRun=False, ShowWhenRun=False,
               WFCreateNoteInput=text("\ufffc", output(rich, "Rich Text from Markdown"))),
        post(text(URL + "?ack=\ufffc", output(nid, "Dictionary Value")), uid()),
        action(EACH, GroupingIdentifier=loop, WFControlFlowMode=2, UUID=uid()),
    ],
}
with tempfile.TemporaryDirectory() as d:
    raw = os.path.join(d, "unsigned.shortcut")
    with open(raw, "wb") as f:
        plistlib.dump(workflow, f, fmt=plistlib.FMT_BINARY)
    subprocess.run(["shortcuts", "sign", "--mode", "people-who-know-me", "--input", raw, "--output", out], check=True)
os.chmod(out, 0o600)
print("signed:", out)
