# Development

Back to the [README](../README.md).

```bash
npm install
npm run lint       # tsc --noEmit
npm run build
npm run test:run   # unit tests use recorded fixtures; no live CLI calls
```

The legacy Gemini CLI integration test makes a live call and runs only with
`AOG_RUN_GEMINI_INTEGRATION=1`.
