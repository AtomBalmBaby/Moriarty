const path = require('path');
const { defineConfig } = require('@vscode/test-cli');

const extensionRoot = __dirname;
const workspace = process.env.MORIARTY_TEST_WORKSPACE_DIR || path.join(extensionRoot, 'test-results', 'workspace');
const userData = process.env.MORIARTY_TEST_USER_DATA_DIR || path.join(extensionRoot, '.vscode-test', 'user-data');
const extensions = process.env.MORIARTY_TEST_EXTENSION_DIR || path.join(extensionRoot, '.vscode-test', 'extensions');

module.exports = defineConfig({
  files: ['out-test/test/suite/*.test.js'],
  extensionDevelopmentPath: extensionRoot,
  workspaceFolder: workspace,
  launchArgs: [
    workspace,
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensions}`,
    '--disable-extensions',
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes'
  ],
  env: { ...process.env },
  mocha: {
    timeout: 20000,
    reporter: 'spec',
    forbidPending: false,
    failZero: true
  }
});
