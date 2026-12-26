# Coding agent egress: who gets the registry credential?

Guest includes setup processes, not just the agent. These are documented mechanisms, not runtime tests or claims about every credential a product uses.

**Direct precedent — [Claude Code on the web](https://code.claude.com/docs/en/cloud-environments#add-network-secrets).** In Anthropic-hosted environments, the real network secret stays outside the VM. The agent proxy adds it after egress for matching hosts. The [setup guide](https://code.claude.com/docs/en/cloud-environments#use-an-api-key-in-a-setup-script) explicitly uses `with-network-secrets npm install` against a company registry. The helper is not present in every session, the client must honor `HTTPS_PROXY`, and public registries such as `registry.npmjs.org` are excluded. This is authenticated forwarding, not evidence of a package mirror or setup-only authorization.

## Other outside-guest injection

- [Grok Build](https://docs.grok.com/build/agents-window/cloud-agent/http-secrets.md) ([Cursor documentation](https://cursor.com/docs/cloud-agent/http-secrets.md) redirected here on 2026-12-26; this describes the destination only): the VM gets a placeholder; an external proxy substitutes the credential for the configured HTTPS host and header. Environment and Dockerfile builds exclude HTTP secrets. Do not assume this protects install scripts during builds.
- [E2B](https://docs.e2b.dev/secrets/inject.md): the egress proxy resolves a stored secret reference outside the sandbox for matching HTTPS requests. With name-based rules, any process targeting that host can exercise the credential; randomized placeholders narrow access.
- [Daytona](https://www.daytona.io/docs/en/secrets.md): the guest gets an opaque placeholder in its environment. The outbound proxy replaces it in HTTPS headers. Omitting `hosts` permits substitution at **any** host, including one controlled by guest code.

## Real secret available inside the guest

- [OpenAI Codex cloud](https://developers.openai.com/codex/cloud/environments.md): setup scripts receive decrypted secrets; Codex removes them before the agent phase. This limits time, not setup-code access. Removal alone does not establish that copies written by scripts are erased.
- [GitHub Copilot cloud agent](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-cloud-agent/configure-secrets-and-variables): ordinary Agents secrets for internal registries are environment variables accessible to agent commands, including on cloud sandboxes. On GitHub Actions, `copilot-setup-steps.yml` can use them too; setup is not a cutoff. `COPILOT_MCP_` secrets are MCP-only.

**Design implication:** keeping token bytes out of the guest still delegates authenticated requests. Restrict destinations and registry permissions, and trust the upstream not to reflect credentials back to the guest.
