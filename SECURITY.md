# Security

## Supported versions

| Version | Supported |
|---------|-----------|
| 1.x     | :white_check_mark: |

## Reporting a vulnerability

Please disclose security issues responsibly. Open an issue or contact the maintainer. Do not post credentials, API keys, or captured browser data in public issues.

## Security model

- AI Browser Control automates a browser tab on **your** machine. It is not a sandbox and not a security boundary.
- The Chrome extension connects only to `localhost` (or LAN) on the host port you choose. It does not phone home and requires no sign-in.
- Restrict the AI to trusted domains with `ALLOWED_URLS`.
- Require human approval for sensitive actions with `CONFIRM_ACTIONS`.
- Treat AI-proposed actions as suggestions — you can deny any action.

## Local-only defaults

No data is sent to any AI provider unless you configure `AI_BASE_URL` and `AI_API_KEY`. Even then, only the prompts you send are forwarded. No credentials are stored by this software.
