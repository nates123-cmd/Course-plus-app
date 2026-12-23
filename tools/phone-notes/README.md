# Claude app -> Apple Notes

`note_save` (suite-mcp) queues a row in `phone_notes`. The iPhone Shortcut
"Save Claude Notes" pulls waiting notes from the `phone-notes` function, creates
each one in Apple Notes, then acks it. No Mac or home server involved.

- Rebuild: `python3 tools/phone-notes/build_shortcut.py ~/.phone-notes-key out.shortcut`
  (macOS only). The key is inside the output file: never commit or share it.
- Trigger: Shortcuts > Automation > App > Claude > Is Closed > Run Immediately.
- Revoke the key: set `revoked_at` on its `phone_notes_keys` row.
- A pulled note is leased for 2 minutes; without an ack it is offered again.
