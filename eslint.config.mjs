import { medplumEslintConfig } from '@medplum/eslint-config';
import { defineConfig } from 'eslint/config';

export default defineConfig(
  medplumEslintConfig,
  {
    rules: {
      'header/header': 'off',
    },
  },
  {
    // Terminal UI entry point; there is no fast refresh.
    files: ['src/opentui/**'],
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  }
);
