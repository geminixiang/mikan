# Local multiuser testing and session attachment

The developer CLI should drive a disposable Mikan daemon through the same adapter and authorization boundaries used in normal operation. The local Slack fixture supplies two synthetic identities and controls the transport and model. Run `npm run test:e2e:slack:fixture` to exercise the real daemon, Office histories and Docker containers without a Slack account.

## Existing owners

| Capability                    | Owner and evidence                                                                                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Receive a synthetic message   | The Slack fixture delivers a Socket Mode event. The Slack adapter and the daemon's existing intake decide which user and Office can run.                                                                       |
| Inspect an authorized session | The Session View token is bound to an exact session key and the original view grant. The session store verifies the current instance and the runtime projects its visible transcript.                          |
| Follow a running session      | `RunEventHub` scopes events by platform, Office and session. Session View turns those events into status and a refreshed transcript through the view grant. Raw tool output and assistant deltas are internal. |
| Stop viewing                  | Closing the response releases the subscriptions. Revoking the view grant closes an idle stream at its next heartbeat and denies further event delivery. The run keeps its own lifetime.                        |
| Try another synthetic user    | The test transport supplies a different Slack caller and DM. It does not change an existing view grant or reuse the previous user's identity.                                                                  |

## Delivery sequence

1. **Protect the existing view lifecycle.** Verify that revoking an idle stream ends it, and keep the existing regression that a session link never confers its issuer's personal authority.
2. **Connect a developer terminal to the real test daemon.** Use fixture input to send events as Alice and Bob. Use an actual Session View grant to read or follow the authorized session. Verify a cross-session refusal and a reconnect through the real path.
3. **Exercise a real Vault grant from that same daemon.** Replace the external issuer only. Verify that one owner's new requests stop after disconnect, a sibling stays authorized, and an already submitted write has an explicit outcome.

Production operator access to private transcript content is a separate permission decision. The internal run event subscription alone grants no access.
