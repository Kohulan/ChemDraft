# Shared assistant tools

## 0.1.30

Tools contributed by an installed, enabled plugin are available in MCP sessions opened by other
plugins through `assistant.createToolSession`. Declare `assistant.tools.share` and register
`onAssistantToolCall` with the Worker runtime. Each plugin may contribute up to eight tools.

```json
{
  "apiVersion": "^0.1.30",
  "permissions": ["assistant.tools.share", "document.read", "selection.read"],
  "contributes": {
    "assistantTools": [
      {
        "name": "summarize_selection",
        "description": "Summarize the selected objects.",
        "inputSchema": { "type": "object", "additionalProperties": false },
        "timeoutSeconds": 30
      }
    ]
  }
}
```

Names match `/^[a-z][a-z0-9_]{0,47}$/`. Descriptions have at most 1,000 characters.
An input schema is a JSON object of at most 16 KiB when serialized as UTF-8 JSON. Validate the
received arguments in the handler. A deadline is an integer from 1 through 600 seconds and
defaults to 120 seconds. The deadline covers Worker startup, native handoff arming, and the
handler. Check the handler's abort signal during work and release resources when it aborts.

The session catalog uses the contributed name and prefixes its description with the owner's
display name in square brackets. Host and session-local names take precedence. All shared tools
with a colliding name are omitted and ChemDraft logs a warning. Reopen a session to pick up
new registrations. Disabling, uninstalling, or replacing the owner revokes its existing entries.

The handler receives `(context, { sessionId, name, input }, signal)` in the owner's Worker. Its
capabilities use the owner's declared permissions. Document and selection reads follow the
drawing and selection captured at Send, including after the user switches tabs. Applying a patch
or inserting a table also requires `document.read`, `selection.read`, `document.write`, and
`chemistry.compute`. The host verifies patches against the original selection and the request's
committed insertions. Writes join the request's labelled undo entry.

An owner that declares `apps.handoff` and `native.execute` needs a host-authorized relay scoped to
the shared invocation. App handoff provenance checks still apply, and each send or companion run
requires a native confirmation. Ending the request, cancelling the call or reaching its deadline
cancels its Worker capabilities and disarms the relay.

### Integration

- Add the contribution schema and share permission to the SDK manifest. For handoff, the
  `invokeAssistantTool` Worker frame's host-only `assistantHandoff: true` flag enables the `apps`
  stub for that invocation. Keep ordinary assistant tools and public request tools gated.
- Wire the native armer into `createPluginRuntime`. The existing handoff transport receives
  `{ pluginId, commandId: toolName, nonce: invocationId }` from the host's capability closure.
  Authenticate against the assistant arm for that plugin and invocation ID. The Worker correlates
  by its existing command request ID, so the native token stays in the host.
- The native MCP catalog currently accepts up to 32 tools and a deadline class of up to 480
  seconds. Allow larger shared catalogs within the installed-plugin limits and accept the optional
  `timeoutSeconds` override on entries that require 481–600 seconds. The desktop controller enforces
  the declared deadline for every shared invocation.
