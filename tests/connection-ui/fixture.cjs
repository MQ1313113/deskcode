const fs = require('node:fs')
const path = require('node:path')
const values = {
  userGateway: 'https://user-gateway.example.invalid/private/FAKE_PATH_USER',
  projectGateway: 'https://project-gateway.example.invalid/private/FAKE_PATH_PROJECT',
  customGateway: 'https://custom-gateway.example.invalid/v1',
  customKey: 'FAKE_UI_CUSTOM_KEY_NOT_A_REAL_CREDENTIAL',
  userKey: 'FAKE_LOCAL_USER_KEY_NOT_A_REAL_CREDENTIAL',
  switchedGateway: 'https://changed-gateway.example.invalid/private/FAKE_PATH_CHANGED',
  selectedModel: 'fixture-selected-model',
  secondModel: 'fixture-selected-model-next',
  extra: '# offline UI fixture\nANTHROPIC_MODEL=fake-offline-model\nCONNECTION_UI_FAKE=1'
}
function seed(root, userData) {
  const home = process.env.HOME, project = path.join(root, 'connection-project'), cli = path.join(root, 'fake-cli', 'claude')
  fs.writeFileSync(path.join(root, 'connection-sdk-control.json'), JSON.stringify({ mode: 'forbid' }) + '\n')
  fs.mkdirSync(path.dirname(cli), { recursive: true }); fs.mkdirSync(project, { recursive: true })
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  // Not the real official CLI. Builtins only; no child processes/network at all.
  fs.writeFileSync(cli, '#!/bin/sh\nif [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then\n  printf "99.0.1 (FICTIONAL CONNECTION UI FIXTURE)\\n"\n  exit 0\nfi\nprintf "FORBIDDEN fake CLI operation\\n" >&2\nexit 97\n', { mode: 0o700 })
  const data = path.join(userData, 'data'), settings = JSON.parse(fs.readFileSync(path.join(data, 'settings.json')))
  Object.assign(settings, { claudePath: cli, apiKeyKind: 'apiKey' })
  delete settings.connectionMode // Assert real migration/default => follow.
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify(settings) + '\n')
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: values.userGateway, ANTHROPIC_API_KEY: values.userKey } }) + '\n')
  fs.writeFileSync(path.join(data, 'projects.json'), JSON.stringify({ mine: [{ path: project, addedAt: 1 }], recent: [{ path: project, lastUsed: 1 }], trusted: [project], hidden: [], names: {}, pinned: [], order: [project], lastParent: root }) + '\n')
}
module.exports = { seed, values }
