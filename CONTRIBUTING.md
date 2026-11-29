# Contributing

Thanks for contributing to AI Browser Control.

## Development setup

```bash
git clone https://github.com/PyMite6941/ai-browser-control.git
cd ai-browser-control
npm install
npm run build   # tsc
npm test        # vitest
```

## Project layout

- `src/` — TypeScript source: `types.ts`, `cdp-client.ts`, `browser-controller.ts`, `server.ts`, `cli.ts`, `index.ts`.
- `docs/` — GitHub Pages site (index, setup, usage, monitor).
- `extension/` — Chrome extension (manifest, background, content, popup).
- `tests/` — Vitest tests.

## Pull requests

1. Fork the repo and create a branch from `master`.
2. Add or update tests for any behavior change.
3. Run `npm test` and `npm run build` — both must pass.
4. Open a pull request against `master`.

## Security

Do not commit real API keys, tokens, or credentials. Use `.env.example` for documented configuration and `.env` (gitignored) for local values.

See [SECURITY.md](./SECURITY.md).
